const {test} = require('node:test');
const assert = require('node:assert/strict');
const {DeviceState} = require('../dist/fglairApi');
const {HeatpumpAccessory} = require('../dist/platformAccessory');

const log = {debug() {}, info() {}, warn() {}, error() {}};

function properties(values) {
  return Object.entries(values).map(([name, value]) => ({property: {name, value}}));
}

function accessory(remoteValues) {
  const instance = Object.create(HeatpumpAccessory.prototype);
  Object.assign(instance, {
    dsn: 'dsn',
    pendingInput: false,
    local_state: new DeviceState(log),
    remote_state: new DeviceState(log, properties(remoteValues)),
    platform: {log, DeviceApi: {}},
  });
  return instance;
}

function set(instance, key, value) {
  instance.onSetState(value, instance.local_state[key], instance.remote_state[key], key);
}

function get(instance, key) {
  return instance.onGetState(instance.remote_state[key], key);
}

test('a set value is returned by get before it is sent', () => {
  const instance = accessory({adjust_temperature: 200});
  set(instance, 'adjust_temperature', 23);
  assert.equal(get(instance, 'adjust_temperature'), 23);
  assert.equal(instance.local_state.adjust_temperature.value, 230);
});

test('the remote sync replaces the optimistic value with the device value', async () => {
  const instance = accessory({adjust_temperature: 200});
  set(instance, 'adjust_temperature', 23);
  instance.local_state.adjust_temperature.reset();
  instance.platform.DeviceApi.getDeviceProperties = async () => properties({adjust_temperature: 215});
  await instance.remoteSync();
  assert.equal(get(instance, 'adjust_temperature'), 21.5);
});

test('a value set during a remote sync is not reverted by its response', async () => {
  const instance = accessory({adjust_temperature: 200});
  instance.platform.DeviceApi.getDeviceProperties = async () => {
    // HomeKit sets a new value while the request is in flight.
    set(instance, 'adjust_temperature', 23);
    return properties({adjust_temperature: 200});
  };
  await instance.remoteSync();
  assert.equal(get(instance, 'adjust_temperature'), 23);
});
