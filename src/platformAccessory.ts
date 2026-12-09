import {Characteristic, CharacteristicValue, PlatformAccessory, Service} from 'homebridge';

import {FujitsuPlatformPlugin} from './platform';
import {DeviceState, isRetryableError, NormalizedProperty, OperationMode} from './fglairApi';
import {DeviceInfoResponse, DevicePropertiesResponse} from './apiResponse';

/**
 * Up to 1.1.0 the fan and slat services added ConfiguredName to their optional
 * characteristics on every launch. HAP doesn't dedupe that list and it is saved in
 * the accessory cache, so it grew by one entry per service per restart; one
 * long-running install reached 378,000 copies per service and a 239 MB cache.
 * Remove the duplicates from a cached accessory and return how many were removed.
 */
export function removeDuplicateOptionalCharacteristics(accessory: PlatformAccessory): number {
  let removed = 0;
  for (const service of accessory.services) {
    const seen = new Set<string>();
    const unique: Characteristic[] = [];
    for (const characteristic of service.optionalCharacteristics) {
      if (!seen.has(characteristic.UUID)) {
        seen.add(characteristic.UUID);
        unique.push(characteristic);
      }
    }
    removed += service.optionalCharacteristics.length - unique.length;
    // Replace the contents in place rather than reassigning the array.
    service.optionalCharacteristics.length = 0;
    service.optionalCharacteristics.push(...unique);
  }
  return removed;
}

/**
 * Platform Accessory
 * An instance of this class is created for each accessory your platform registers
 * Each accessory may expose multiple services of different service types.
 */
export class HeatpumpAccessory {
  private readonly thermostat: Service;
  private readonly fan: Service;
  private readonly hslat: Service;
  private readonly vslat: Service;

  private readonly fahrenheit: boolean;

  private remote_state: DeviceState;
  private local_state: DeviceState;

  private dsn: string;

  private main_loop_counter = 0;
  private updating = false;
  private retryAfter = 0;
  private failures = 0;
  private pendingInput = false;

  // Backoff after failed updates: 5s, doubling on each consecutive failure, up to 5 minutes.
  // While a HomeKit command is still waiting to be sent, retries are at most 30 seconds apart.
  private static readonly RETRY_BASE_MS = 5000;
  private static readonly RETRY_MAX_MS = 5 * 60 * 1000;
  private static readonly PENDING_RETRY_MAX_MS = 30 * 1000;

  constructor(
    private readonly platform: FujitsuPlatformPlugin,
    private readonly accessory: PlatformAccessory,
    private readonly deviceInfo: DeviceInfoResponse,
    deviceProperties: DevicePropertiesResponse,
  ) {
    this.dsn = deviceInfo.dsn;
    this.remote_state = new DeviceState(platform.log, deviceProperties);
    this.local_state = new DeviceState(platform.log);

    // Temperature in fahrenheit
    this.fahrenheit = platform.config['temperature_unit'] !== undefined && platform.config['temperature_unit'] === 'fahrenheit';

    // set accessory information
    this.accessory.getService(this.platform.Service.AccessoryInformation)!
      .setCharacteristic(this.platform.Characteristic.Manufacturer, deviceInfo.product_name)
      .setCharacteristic(this.platform.Characteristic.Model, deviceInfo.model)
      .setCharacteristic(this.platform.Characteristic.SerialNumber, deviceInfo.dsn)
      .setCharacteristic(this.platform.Characteristic.FirmwareRevision, deviceInfo.sw_version)
      .setCharacteristic(this.platform.Characteristic.Name, this.remote_state.device_name.value);

    // Create the thermostat service
    this.thermostat = this.createThermostatService(this.fahrenheit);

    // Create the fan service
    this.fan = this.createFanService(this.thermostat);

    // Create vertical slat
    this.vslat = this.createVerticalSlatService(this.thermostat);

    // Create horizontal slat
    this.hslat = this.createHorizontalSlatService(this.thermostat);

    // Set initial state
    this.updateCurrentTemp();

    // Main update loop (every second)
    setInterval(this.mainUpdateLoop.bind(this), 1000);

    // Timer to update current temp every 2 minutes
    setInterval(this.updateCurrentTemp.bind(this), 2 * 60 * 1000);
  }

  /** Set a service's ConfiguredName, declaring it as optional only the first time. */
  private setConfiguredName(service: Service, name: string) {
    const configuredName = this.platform.Characteristic.ConfiguredName;
    if (!service.optionalCharacteristics.some(characteristic => characteristic.UUID === configuredName.UUID)) {
      service.addOptionalCharacteristic(configuredName);
    }
    service.updateCharacteristic(configuredName, name);
  }

  private createThermostatService(fahrenheit: boolean): Service {
    const thermostat = this.accessory.getService(this.platform.Service.Thermostat) ||
      this.accessory.addService(this.platform.Service.Thermostat);

    thermostat.setPrimaryService(true);
    this.setConfiguredName(thermostat, 'Heatpump');

    let temp_unit;
    if(fahrenheit) {
      temp_unit = this.platform.Characteristic.TemperatureDisplayUnits.FAHRENHEIT;
    } else {
      temp_unit = this.platform.Characteristic.TemperatureDisplayUnits.CELSIUS;
    }
    thermostat.updateCharacteristic(this.platform.Characteristic.TemperatureDisplayUnits, temp_unit);

    this.setHandlers(
      thermostat.getCharacteristic(this.platform.Characteristic.TargetHeatingCoolingState),
      this.remote_state.operation_mode,
      this.local_state.operation_mode,
    );

    this.setHandlers(
      thermostat.getCharacteristic(this.platform.Characteristic.TargetTemperature),
      this.remote_state.adjust_temperature,
      this.local_state.adjust_temperature,
    ).setProps({
      minStep: fahrenheit ? 1 : 0.5,
    });

    this.setHandlers(
      thermostat.getCharacteristic(this.platform.Characteristic.CurrentTemperature),
      this.remote_state.display_temperature,
      null,
    ).setProps({
      minStep: fahrenheit ? 1 : 0.25,
    });

    thermostat.getCharacteristic(this.platform.Characteristic.CurrentHeatingCoolingState)
      .onGet(() => {
        let CurrentHeatingCoolingState = this.platform.Characteristic.CurrentHeatingCoolingState.OFF;

        if (this.remote_state.operation_mode.value === OperationMode.cool ||
          this.remote_state.operation_mode.value === OperationMode.auto ||
          this.remote_state.operation_mode.value === OperationMode.dry) {
          if (this.remote_state.display_temperature.normalized_value > this.remote_state.adjust_temperature.normalized_value) {
            CurrentHeatingCoolingState = this.platform.Characteristic.CurrentHeatingCoolingState.COOL;
          }
        }

        if (this.remote_state.operation_mode.value === OperationMode.heat ||
          this.remote_state.operation_mode.value === OperationMode.auto) {
          if (this.remote_state.display_temperature.normalized_value < this.remote_state.adjust_temperature.normalized_value) {
            CurrentHeatingCoolingState = this.platform.Characteristic.CurrentHeatingCoolingState.HEAT;
          }
        }

        this.platform.log.debug('CurrentHeatingCoolingState onGet', CurrentHeatingCoolingState);
        return CurrentHeatingCoolingState;
      });

    return thermostat;
  }

  private createFanService(mainService: Service): Service {
    const fan = this.accessory.getService(this.platform.Service.Fan) ||
      this.accessory.addService(this.platform.Service.Fan);

    fan.setPrimaryService(false);
    mainService.addLinkedService(fan);
    this.setConfiguredName(fan, 'Fan');

    this.setHandlers(
      fan.getCharacteristic(this.platform.Characteristic.RotationSpeed),
      this.remote_state.fan_speed,
      this.local_state.fan_speed,
    ).setProps({
      minValue: 0,
      maxValue: 100,
      minStep: 25,
    });

    fan.getCharacteristic(this.platform.Characteristic.On)
      .onGet(() => {
        const value = this.remote_state.operation_mode.value !== OperationMode.off;
        this.platform.log.debug('On onGet', value);
        return value;
      });

    return fan;
  }

  private createVerticalSlatService(mainService: Service) : Service {
    const vslat = this.accessory.getService('vertical') ||
      this.accessory.addService(this.platform.Service.Slats, 'vertical', 'v');

    vslat.setPrimaryService(false);
    mainService.addLinkedService(vslat);
    vslat.updateCharacteristic(this.platform.Characteristic.SlatType, this.platform.Characteristic.SlatType.VERTICAL);
    this.setConfiguredName(vslat, 'Vertical');

    this.setHandlers(
      vslat.getCharacteristic(this.platform.Characteristic.SwingMode),
      this.remote_state.af_vertical_swing,
      this.local_state.af_vertical_swing,
    );

    this.setHandlers(
      vslat.getCharacteristic(this.platform.Characteristic.TargetTiltAngle),
      this.remote_state.af_vertical_direction,
      this.local_state.af_vertical_direction,
    ).setProps({
      minValue: 0,
      maxValue: 70,
      minStep: 10,
    });

    vslat.getCharacteristic(this.platform.Characteristic.CurrentSlatState)
      .onGet(() => {
        const value = this.slatState(this.remote_state.af_vertical_swing.value);
        this.platform.log.debug('CurrentSlatState onGet', value);
        return value;
      });

    return vslat;
  }

  private createHorizontalSlatService(mainService: Service) : Service {
    const hslat = this.accessory.getService('horizontal') ||
      this.accessory.addService(this.platform.Service.Slats, 'horizontal', 'h');

    hslat.setPrimaryService(false);
    mainService.addLinkedService(hslat);
    hslat.updateCharacteristic(this.platform.Characteristic.SlatType, this.platform.Characteristic.SlatType.HORIZONTAL);
    this.setConfiguredName(hslat, 'Horizontal');

    this.setHandlers(
      hslat.getCharacteristic(this.platform.Characteristic.SwingMode),
      this.remote_state.af_horizontal_swing,
      this.local_state.af_horizontal_swing,
    );

    this.setHandlers(
      hslat.getCharacteristic(this.platform.Characteristic.TargetTiltAngle),
      this.remote_state.af_horizontal_direction,
      this.local_state.af_horizontal_direction,
    ).setProps({
      minValue: -40,
      maxValue: 40,
      minStep: 20,
    });

    hslat.getCharacteristic(this.platform.Characteristic.CurrentSlatState)
      .onGet(() => {
        const value = this.slatState(this.remote_state.af_horizontal_swing.value);
        this.platform.log.debug('CurrentSlatState onGet', value);
        return value;
      });

    return hslat;
  }

  private updateCurrentTemp() {
    this.local_state.get_prop.value = true;
    this.platform.log.debug('updateCurrentTemp');
  }

  private async mainUpdateLoop() {
    const inBackoff = Date.now() < this.retryAfter;
    // New HomeKit input skips the backoff, so a command is sent as soon as it is made.
    if (this.updating || (inBackoff && !this.pendingInput)) {
      return;
    }
    this.updating = true;
    this.pendingInput = false;
    try {
      await this.updateLoop();
      this.failures = 0;
      this.retryAfter = 0;
    } catch (error) {
      // An early attempt made for HomeKit input does not count as another failure, so repeated
      // input during an outage cannot push background polling further out.
      if (!inBackoff) {
        this.failures += 1;
      }
      let delay = Math.min(
        HeatpumpAccessory.RETRY_BASE_MS * 2 ** Math.max(this.failures - 1, 0),
        HeatpumpAccessory.RETRY_MAX_MS,
      );
      if (this.hasPendingCommands()) {
        // A command that failed to send is retried sooner than a background poll would be.
        delay = Math.min(delay, HeatpumpAccessory.PENDING_RETRY_MAX_MS);
      }
      const now = Date.now();
      this.retryAfter = inBackoff ? Math.min(this.retryAfter, now + delay) : now + delay;
      // Make the first update after the backoff a full sync.
      this.main_loop_counter = 29;
      this.platform.log.error(
        `FGLair update failed; retrying in ${Math.ceil((this.retryAfter - now) / 1000)} seconds:`,
        error instanceof Error ? error.message : String(error),
      );
    } finally {
      this.updating = false;
    }
  }

  private hasPendingCommands(): boolean {
    return Object.keys(this.local_state.getInitialized()).length > 0;
  }

  private async updateLoop() {
    this.main_loop_counter += 1;
    this.main_loop_counter %= 30;

    // See if we need to send any property updates
    const initialized = this.local_state.getInitialized();
    for (const key in initialized) {
      // Reset any keys in the local state we are about to send.
      this.local_state[key].reset();
    }
    this.platform.log.debug('Event loop: (counter) (local_state)', this.main_loop_counter, initialized);
    if(Object.keys(initialized).length > 0) {
      try {
        await this.platform.DeviceApi.setDeviceProperties(this.dsn, initialized);
      } catch (error) {
        if (!isRetryableError(error)) {
          // FGLair rejected the values themselves; resending them would fail forever
          // and block every later sync. Drop them and resync so HomeKit shows the real state.
          this.platform.log.error(
            'FGLair rejected property update; discarding:',
            initialized,
            error instanceof Error ? error.message : String(error),
          );
          await this.remoteSync();
          return;
        }
        for (const key in initialized) {
          if (!this.local_state[key].initialized()) {
            this.local_state[key].value = initialized[key];
          }
        }
        throw error;
      }
      await this.remoteSync();
    } else if (this.main_loop_counter === 0) {
      // Sync remote values every 30 seconds
      await this.remoteSync();
    }
  }

  private onSetState<ValueType, NormalizedType>(
    x: CharacteristicValue,
    local_property: NormalizedProperty<ValueType, NormalizedType>,
    remote_property: NormalizedProperty<ValueType, NormalizedType>,
    name: string) {
    local_property.normalized_value = x as NormalizedType;
    // Show the new value straight away; the next remote sync replaces it with the device's.
    remote_property.normalized_value = x as NormalizedType;
    this.pendingInput = true;
    this.platform.log.debug(`${name} onSet`, x);
  }

  private onGetState<ValueType, NormalizedType>(
    property: NormalizedProperty<ValueType, NormalizedType>,
    name: string,
  ): CharacteristicValue {
    this.platform.log.debug(`${name} onGet`, property.normalized_value);
    return property.normalized_value as CharacteristicValue;
  }

  private setHandlers<ValueType, NormalizedType>(
    characteristic: Characteristic,
    remote_property: NormalizedProperty<ValueType, NormalizedType>,
    local_property: NormalizedProperty<ValueType, NormalizedType> | null,
  ): Characteristic {
    characteristic.onGet(() => this.onGetState(remote_property, characteristic.constructor.name));
    if (local_property !== null) {
      characteristic.onSet(x => this.onSetState(x, local_property, remote_property, characteristic.constructor.name));
    }

    return characteristic;
  }

  protected async remoteSync() {
    return this.platform.DeviceApi.getDeviceProperties(this.dsn)
      .then(getPropertiesResponse => {
        this.remote_state.setProperties(getPropertiesResponse);
        // Values set while this request was in flight haven't been sent yet, so the
        // response can't include them. Keep showing them until they are sent.
        const pending = this.local_state.getInitialized();
        for (const key in pending) {
          this.remote_state[key].value = pending[key];
        }
        this.platform.log.debug('Sync device properties.');
        this.platform.log.debug('Local state: ', this.local_state.getInitialized());
        this.platform.log.debug('Remote state: ', this.remote_state.getInitialized());
      });
  }

  protected slatState(swing: boolean) {
    return swing ? this.platform.Characteristic.CurrentSlatState.SWINGING : this.platform.Characteristic.CurrentSlatState.FIXED;
  }
}
