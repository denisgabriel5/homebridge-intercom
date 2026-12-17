import type { Characteristic, CharacteristicValue, Service } from 'homebridge';
import { IntercomAccessory } from '../intercomAccessory.js';
import axios from 'axios';

// how long to wait for the Shelly Uni to answer a button request
const REQUEST_TIMEOUT_MS = 5000;

const BUTTONS = ['open', 'talk'] as const;
type Button = typeof BUTTONS[number];

export class ShellyUniLockMechanism {
  private readonly Service: typeof Service;
  private readonly Characteristic: typeof Characteristic;
  private displayName = 'LockMechanism';
  private opening = false;
  private lockTimer?: NodeJS.Timeout;
  public service: Service;

  constructor(
    private parent: IntercomAccessory,
  ) {
    this.Service = this.parent.platform.api.hap.Service;
    this.Characteristic = this.parent.platform.api.hap.Characteristic;

    this.service = this.parent.accessory.getService(this.displayName) ||
      this.parent.accessory.addService(this.Service.LockMechanism, this.displayName);

    this.service.setCharacteristic(this.Characteristic.Name, this.displayName);

    // create handlers for required characteristics
    this.service.getCharacteristic(this.Characteristic.LockCurrentState)
      .onGet(this.handleLockCurrentStateGet.bind(this));

    this.service.getCharacteristic(this.Characteristic.LockTargetState)
      .onGet(this.handleLockTargetStateGet.bind(this))
      .onSet(this.handleLockTargetStateSet.bind(this));

    this.service.setCharacteristic(this.Characteristic.LockTargetState, this.Characteristic.LockTargetState.SECURED);
    this.service.setCharacteristic(this.Characteristic.LockCurrentState, this.Characteristic.LockCurrentState.SECURED);
  }

  /**
   * Handle requests to get the current value of the "Lock Current State" characteristic
   */
  handleLockCurrentStateGet() {
    const value = this.service.getCharacteristic(this.Characteristic.LockCurrentState).value;

    this.parent.platform.log.debug('Triggered GET LockCurrentState: ', value);

    return value;
  }


  /**
   * Handle requests to get the current value of the "Lock Target State" characteristic
   */
  handleLockTargetStateGet() {
    const value = this.service.getCharacteristic(this.Characteristic.LockTargetState).value;

    this.parent.platform.log.debug('Triggered GET LockTargetState: ', value);

    return value;
  }

  /**
   * Handle requests to set the "Lock Target State" characteristic
   */
  handleLockTargetStateSet(value: CharacteristicValue) {
    this.parent.platform.log.debug('Triggered SET LockTargetState: ', value);

    // the door locks automatially so we ignore locking requests altogether
    if (value === this.Characteristic.LockTargetState.SECURED) {
      return;
    }

    if (this.opening) {
      this.parent.platform.log.debug('Intercom is already being opened, ignoring request');
      return;
    }

    // press the buttons in the background so HomeKit is not kept waiting between button presses
    void this.open();
  }

  /**
   * Presses the buttons in the configured order and reports the door as unlocked only if every press succeeded
   */
  private async open() {
    const buttons = (this.parent.config.shellyUniButtonsOrder ?? '').split('-').map(button => button.trim());
    const invalid = buttons.filter(button => !BUTTONS.includes(button as Button));

    if (buttons.length === 0 || invalid.length > 0) {
      this.parent.platform.log.error(`Buttons pressing order "${this.parent.config.shellyUniButtonsOrder}" is invalid ` +
        `(unknown: ${invalid.join(', ') || 'none'}). Use "open" and "talk" separated by "-", e.g. talk-open-talk.`);
      this.markSecured();
      return;
    }

    this.opening = true;

    try {
      for (let i = 0; i < buttons.length; i++) {
        await this.press(buttons[i] as Button);

        if (i < buttons.length - 1) {
          await this.sleep(this.parent.config.shellyUniButtonsTimeout! * 1000);
        }
      }
    } catch (err) {
      this.parent.platform.log.error(`Could not open the intercom: ${this.describeError(err)}`);
      this.markSecured();
      return;
    } finally {
      this.opening = false;
    }

    // mark the intercom as open/unlocked/unsecured
    this.service.updateCharacteristic(this.Characteristic.LockTargetState, this.Characteristic.LockTargetState.UNSECURED);
    this.service.updateCharacteristic(this.Characteristic.LockCurrentState, this.Characteristic.LockCurrentState.UNSECURED);
    this.parent.platform.log.info('Intercom opened');

    // in the end, mark the intercom as closed/locked/secured
    clearTimeout(this.lockTimer);
    this.lockTimer = setTimeout(() => {
      this.markSecured();
      this.parent.platform.log.info('Intercom closed');
    }, this.parent.config.timeout! * 1000);
  }

  private async press(button: Button) {
    const url = button === 'open' ? this.parent.config.shellyUniOpenUrl! : this.parent.config.shellyUniTalkUrl!;
    const label = button === 'open' ? 'Open' : 'Talk';

    try {
      await axios.get(url, { timeout: REQUEST_TIMEOUT_MS });
    } catch (err) {
      throw new Error(`${label} button request failed (${this.describeError(err)})`);
    }

    this.parent.platform.log.info(`Intercom ${label} button pressed`);
  }

  private markSecured() {
    this.service.updateCharacteristic(this.Characteristic.LockTargetState, this.Characteristic.LockTargetState.SECURED);
    this.service.updateCharacteristic(this.Characteristic.LockCurrentState, this.Characteristic.LockCurrentState.SECURED);
  }

  private describeError(err: unknown) {
    if (axios.isAxiosError(err)) {
      return err.message || err.code || 'unknown error';
    }
    return err instanceof Error ? err.message : String(err);
  }

  /**
   * Delays the execution for a number of specified milliseconds
   */
  sleep(ms: number) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }
}
