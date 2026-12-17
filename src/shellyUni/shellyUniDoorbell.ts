import type { Characteristic, Service } from 'homebridge';
import axios from 'axios';
import http from 'node:http';

import { IntercomAccessory } from '../intercomAccessory.js';

// how long to wait for the Shelly Uni to answer a status request
const REQUEST_TIMEOUT_MS = 5000;

export class ShellyUniDoorbell {
  private readonly Service: typeof Service;
  private readonly Characteristic: typeof Characteristic;
  private displayName = 'Doorbell';
  private ringSensorService;
  private ringSuppressed;
  private server!: http.Server;
  private pollFailing = false;

  public service: Service;

  constructor(
    private parent: IntercomAccessory,
  ) {
    this.Service = this.parent.platform.api.hap.Service;
    this.Characteristic = this.parent.platform.api.hap.Characteristic;

    // create or find an exisitng service for a doorbell
    this.service = this.parent.accessory.getService(this.displayName) ||
      this.parent.accessory.addService(this.Service.Doorbell, this.displayName);

    // create or find an exisitng service for a occupancy sensor, which will be used in automations to signal when the intercom is ringing
    this.ringSensorService = this.parent.accessory.getService('Intercom Ring Sensor') ||
      this.parent.accessory.addService(this.Service.OccupancySensor, 'Intercom Ring Sensor');

    // create handlers for required characteristics
    this.ringSensorService.getCharacteristic(this.Characteristic.OccupancyDetected)
      .onGet(this.handleOccupancyDetectedGet.bind(this));
    this.ringSuppressed = false;

    if (!this.parent.config.shellyUniPollingInterval!) {
      this.parent.platform.log.warn('Polling interval is not set, defaulting to 1 second.');
      this.parent.config.shellyUniPollingInterval = 1;
    }

    switch (this.parent.config.shellyUniRingNotificationType) {
      case 'request':
        this.parent.platform.log.info('Request enabled, initializing webhook...');
        this.initializeWebhook();
        break;
      case 'poll':
      default:
        this.parent.platform.log.info('Polling enabled, initializing polling...');
        this.initializePolling();
        break;
    }

    this.parent.platform.log.info('Initialized Shelly Uni Intercom: ', this.parent.accessory.displayName);
  }

  private initializeWebhook() {
    this.server = http.createServer((req, res) => {
      if (req.url?.startsWith('/ringing') && req.method === 'GET') {
        const url = new URL(req.url, `http://${req.headers.host}`);
        const status = url.searchParams.get('status');

        if (!status) {
          res.writeHead(400, { 'Content-Type': 'text/plain' });
          res.end('Bad Request: Missing status parameter');
          this.parent.platform.log.error('Missing status parameter');
          return;
        }

        this.parent.platform.log.info('Received ringing notification: ' +
          `(ip: ${req.socket.localAddress!}, port: ${req.socket.localPort!})`);
        this.processRingStatus(status);

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
      } else {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('Not Found');
      }
    });

    const port = this.parent.config.shellyUniWebhookPort!;

    this.server.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE') {
        this.parent.platform.log.error(`Cannot listen for ringing requests: port ${port} is already in use. ` +
          'Choose another Webhook Port in the plugin settings and restart Homebridge.');
      } else {
        this.parent.platform.log.error(`Webhook server error on port ${port}: ${err.message}`);
      }
    });

    this.server.listen(port, () => {
      this.parent.platform.log.info('Intercom plugin is listening for ringing requests on port:', port);
    });
  }

  private initializePolling() {
    const intervalMs = this.parent.config.shellyUniPollingInterval! * 1000;

    // schedule the next poll only after the current one has finished, so slow responses never pile up
    const poll = async () => {
      await this.pollStatus();
      setTimeout(poll, intervalMs);
    };

    setTimeout(poll, intervalMs);
  }

  private async pollStatus() {
    let statusData;

    try {
      statusData = (await axios.get(this.parent.config.shellyUniStatusUrl!, { timeout: REQUEST_TIMEOUT_MS })).data;
    } catch (err) {
      // log the first failure as a warning, then stay quiet until the Shelly Uni is reachable again
      if (!this.pollFailing) {
        this.parent.platform.log.warn(`Cannot reach the Shelly Uni status URL (${this.describeError(err)}). ` +
          'Will keep retrying and report when it is back.');
        this.pollFailing = true;
      } else {
        this.parent.platform.log.debug('Status request failed again:', this.describeError(err));
      }
      return;
    }

    if (this.pollFailing) {
      this.parent.platform.log.info('Shelly Uni status URL is reachable again');
      this.pollFailing = false;
    }

    const status = this.parent.config.shellyUniStatusJsonPath!.split('.').reduce((k, v) => {
      return k && k[v];
    }, statusData);

    if (status === undefined) {
      this.parent.platform.log.error('Status value is undefined, please check your configuration');
      return;
    }

    this.parent.platform.log.debug('Checking status of the intercom: ', status);
    this.processRingStatus(status);
  }

  private processRingStatus(rawStatus: unknown) {
    const status = parseFloat(String(rawStatus));

    if (Number.isNaN(status)) {
      this.parent.platform.log.error(`Status value "${rawStatus}" is not a number, please check your configuration`);
      return;
    }

    const statusThreshold = parseFloat(String(this.parent.config.shellyUniStatusThreshold!));
    if (status < statusThreshold) {
      if (this.ringSensorService.getCharacteristic(this.Characteristic.OccupancyDetected).value ===
        this.Characteristic.OccupancyDetected.OCCUPANCY_DETECTED) {
        this.parent.platform.log.info('Ringing stopped, clear occupancy detected status');
        this.ringSensorService.updateCharacteristic(this.Characteristic.OccupancyDetected,
          this.Characteristic.OccupancyDetected.OCCUPANCY_NOT_DETECTED);
      } else {
        this.parent.platform.log.debug('Status is below threshold, ignoring notification');
      }
      return;
    }

    if (this.ringSuppressed) {
      this.parent.platform.log.debug('Ring suppressed, ignoring notification');
      return;
    }

    this.parent.platform.log.info('Intercom rang');

    // HAP-NodeJS sends every update of ProgrammableSwitchEvent to HomeKit as a new event, even if the value is the same
    this.service.updateCharacteristic(this.Characteristic.ProgrammableSwitchEvent,
      this.Characteristic.ProgrammableSwitchEvent.SINGLE_PRESS);
    this.ringSensorService.updateCharacteristic(this.Characteristic.OccupancyDetected,
      this.Characteristic.OccupancyDetected.OCCUPANCY_DETECTED);

    this.parent.platform.log.info('Ring suppressed for: ', this.parent.config.shellyUniRingSuppressionTimeout, ' seconds');
    this.ringSuppressed = true;

    setTimeout(() => {
      this.ringSuppressed = false;
      this.ringSensorService.updateCharacteristic(this.Characteristic.OccupancyDetected,
        this.Characteristic.OccupancyDetected.OCCUPANCY_NOT_DETECTED);
      this.parent.platform.log.info('Ring suppression timeout ended');
    }, this.parent.config.shellyUniRingSuppressionTimeout! * 1000);
  }

  private describeError(err: unknown) {
    if (axios.isAxiosError(err)) {
      return err.message || err.code || 'unknown error';
    }
    return err instanceof Error ? err.message : String(err);
  }

  /**
   * Handle requests to get the current value of the "Occupancy Detected" characteristic
   */
  handleOccupancyDetectedGet() {
    const value = this.ringSensorService.getCharacteristic(this.Characteristic.OccupancyDetected).value;

    this.parent.platform.log.debug('Triggered GET OccupancyDetected: ', value);

    return value;
  }

}
