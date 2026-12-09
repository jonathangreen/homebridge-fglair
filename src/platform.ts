import { API, DynamicPlatformPlugin, Logger, PlatformAccessory, PlatformConfig, Service, Characteristic } from 'homebridge';

import { PLATFORM_NAME, PLUGIN_NAME } from './settings';
import { HeatpumpAccessory, removeDuplicateOptionalCharacteristics } from './platformAccessory';
import {FglairApi} from './fglairApi';
import {DeviceInfoResponse, DevicePropertiesResponse} from './apiResponse';

/**
 * FujitsuPlatformPlugin
 * This class is the main constructor for your plugin, this is where you should
 * parse the user config and discover/register accessories with Homebridge.
 */
export class FujitsuPlatformPlugin implements DynamicPlatformPlugin {
  public readonly Service: typeof Service = this.api.hap.Service;
  public readonly Characteristic: typeof Characteristic = this.api.hap.Characteristic;

  // this is used to track restored cached accessories
  public readonly accessories: PlatformAccessory[] = [];

  // cached accessories that configureAccessory repaired, saved once launching finishes
  private readonly repairedAccessories: PlatformAccessory[] = [];

  public DeviceApi: FglairApi;

  constructor(
    public readonly log: Logger,
    public readonly config: PlatformConfig,
    public readonly api: API,
  ) {
    this.log.debug('Finished initializing platform:', this.config.name);

    // When this event is fired it means Homebridge has restored all cached accessories from disk.
    // Dynamic Platform plugins should only register new accessories after this event was fired,
    // in order to ensure they weren't added to homebridge already. This event can also be used
    // to start discovery of new accessories.
    this.api.on('didFinishLaunching', () => {
      log.debug('Executed didFinishLaunching callback');
      this.saveRepairedAccessories();
      // run the method to discover / register your devices as accessories
      this.discoverDevices();
    });

    const tokenPath = this.api.user.storagePath() + '/homebridge-fglair.json';
    this.log.debug('Key persistence path: ', tokenPath);

    this.DeviceApi = new FglairApi(config.username, config.password, log, tokenPath);
  }

  /**
   * This function is invoked when homebridge restores cached accessories from disk at startup.
   * It should be used to setup event handlers for characteristics and update respective values.
   */
  configureAccessory(accessory: PlatformAccessory) {
    this.log.info('Loading accessory from cache:', accessory.displayName);

    // Repair every cached accessory, not just the one discovery matches: one left over from
    // an earlier device would otherwise stay bloated, and so would all of them while discovery fails.
    const removed = removeDuplicateOptionalCharacteristics(accessory);
    if (removed > 0) {
      this.log.info(`Removed ${removed} duplicate cached characteristics from ${accessory.displayName}.`);
      this.repairedAccessories.push(accessory);
    }

    // add the restored accessory to the accessories cache so we can track if it has already been registered
    this.accessories.push(accessory);
  }

  /**
   * Save the accessories configureAccessory repaired. Homebridge writes the whole cache on
   * every save, so this waits until launching finishes, when every accessory is repaired,
   * and saves once rather than once per accessory.
   */
  saveRepairedAccessories() {
    if (this.repairedAccessories.length > 0) {
      this.api.updatePlatformAccessories(this.repairedAccessories.splice(0));
    }
  }

  /**
   * This is an example method showing how to register discovered accessories.
   * Accessories must only be registered once, previously created accessories
   * must not be registered again to prevent "duplicate UUID" errors.
   */
  async discoverDevices() {
    const required = ['name', 'username', 'password', 'mac'];
    for(const setting of required) {
      if(this.config[setting] === undefined) {
        this.log.error(`Required configuration '${setting}' missing. Please define it and restart homebridge.`);
        return;
      }
    }

    const prefix = 'ac-uty-';
    let mac = String(this.config.mac).toLowerCase();
    if (mac.startsWith(prefix)) {
      mac = mac.slice(prefix.length);
    }
    this.log.debug('Device Identifier: ', mac);

    // Only the API calls are retried. Once accessory setup starts, a retry could build
    // a second HeatpumpAccessory alongside the first, each with its own polling timers.
    let device_info: DeviceInfoResponse;
    let device_properties: DevicePropertiesResponse;
    try {
      const devices = await this.DeviceApi.getDevices();
      if (!(mac in devices)) {
        this.log.error(`Device: '${mac}' not found. Please check configuration.`);
        return;
      }
      device_info = devices[mac];
      device_properties = await this.DeviceApi.getDeviceProperties(device_info.dsn);
    } catch (error) {
      this.log.error('FGLair discovery failed; retrying in 30 seconds:', error instanceof Error ? error.message : String(error));
      setTimeout(() => this.discoverDevices(), 30000);
      return;
    }

    try {
      this.setupAccessory(device_info, device_properties);
    } catch (error) {
      this.log.error('Failed to set up FGLair accessory:', error instanceof Error ? error.message : String(error));
    }
  }

  private setupAccessory(device_info: DeviceInfoResponse, device_properties: DevicePropertiesResponse) {
    // create the device + UUID based on its serial number
    this.log.debug('Creating device: ', device_info.dsn);
    const uuid = this.api.hap.uuid.generate(device_info.dsn);

    // see if an accessory with the same uuid has already been registered and restored from
    // the cached devices we stored in the `configureAccessory` method above
    let existingAccessory = this.accessories.find(accessory => accessory.UUID === uuid);

    const reset_cached = false;
    if(reset_cached) {
      for (const accessory of this.accessories) {
        this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      }
      existingAccessory = undefined;
    }

    if (existingAccessory) {
      // the accessory already exists
      this.log.info('Restoring existing accessory from cache:', existingAccessory.displayName);

      // create the accessory handler for the restored accessory
      // this is imported from `platformAccessory.ts`
      new HeatpumpAccessory(this, existingAccessory, device_info, device_properties);
    } else {
      // the accessory does not yet exist, so we need to create it
      this.log.info('Adding new accessory:', this.config.name);

      // create a new accessory
      const accessory = new this.api.platformAccessory(<string>this.config.name, uuid);

      // create the accessory handler for the newly create accessory
      // this is imported from `platformAccessory.ts`
      new HeatpumpAccessory(this, accessory, device_info, device_properties);

      // link the accessory to your platform
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
    }
  }
}
