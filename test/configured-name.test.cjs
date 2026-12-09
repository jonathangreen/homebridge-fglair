const {test} = require('node:test');
const assert = require('node:assert/strict');
const {HeatpumpAccessory} = require('../dist/platformAccessory');

// The HAP library Homebridge uses: hap-nodejs for Homebridge 1, @homebridge/hap-nodejs for 2.
function loadHap() {
  const homebridge = require.resolve('homebridge');
  for (const name of ['@homebridge/hap-nodejs', 'hap-nodejs']) {
    try {
      return require(require.resolve(name, {paths: [homebridge]}));
    } catch {
      // try the next name
    }
  }
  throw new Error('HAP library not found');
}

const hap = loadHap();
const {Accessory, Characteristic, Service, uuid} = hap;
const log = {debug() {}, info() {}, error() {}};

// A HeatpumpAccessory with just enough of a platform to run the cache code.
function heatpump(accessory) {
  const saved = [];
  const messages = [];
  const instance = Object.create(HeatpumpAccessory.prototype);
  instance.accessory = accessory;
  instance.platform = {
    Service, Characteristic,
    log: {...log, info: message => messages.push(message)},
    api: {updatePlatformAccessories: accessories => saved.push(accessories)},
  };
  return {instance, saved, messages};
}

// Homebridge saves accessories with Accessory.serialize and restores them with deserialize.
const restart = accessory => Accessory.deserialize(JSON.parse(JSON.stringify(Accessory.serialize(accessory))));

const configuredNames = service =>
  service.optionalCharacteristics.filter(c => c.UUID === Characteristic.ConfiguredName.UUID).length;

function newAccessory() {
  const accessory = new Accessory('Fujitsu Mini Split', uuid.generate('test-dsn'));
  accessory.addService(Service.Fan);
  accessory.addService(Service.Slats, 'vertical', 'v');
  accessory.addService(Service.Slats, 'horizontal', 'h');
  return accessory;
}

const fanAndSlats = accessory => [accessory.getService(Service.Fan), accessory.getService('vertical'), accessory.getService('horizontal')];
const names = ['Fan', 'Vertical', 'Horizontal'];

// What 1.1.0 did on every launch.
function launchOld(accessory) {
  fanAndSlats(accessory).forEach((service, i) => {
    service.addOptionalCharacteristic(Characteristic.ConfiguredName);
    service.updateCharacteristic(Characteristic.ConfiguredName, names[i]);
  });
}

// What the plugin does now on every launch.
function launchNew(accessory) {
  const {instance, saved} = heatpump(accessory);
  instance.removeDuplicateOptionalCharacteristics();
  fanAndSlats(accessory).forEach((service, i) => instance.setConfiguredName(service, names[i]));
  return saved;
}

test('a cached accessory bloated by old versions is cleaned and saved once', () => {
  let accessory = newAccessory();
  launchOld(accessory);
  for (const service of fanAndSlats(accessory)) {
    for (let i = 0; i < 1000; i++) {
      service.addOptionalCharacteristic(Characteristic.ConfiguredName);
    }
  }
  accessory = restart(accessory);
  const fan = accessory.getService(Service.Fan);
  assert.equal(configuredNames(fan), 1001);
  const otherOptional = fan.optionalCharacteristics.length - 1001;

  const {instance, saved, messages} = heatpump(accessory);
  const removed = instance.removeDuplicateOptionalCharacteristics();

  assert.equal(removed, 3000);
  for (const service of fanAndSlats(accessory)) {
    assert.equal(configuredNames(service), 1);
    const uuids = service.optionalCharacteristics.map(c => c.UUID);
    assert.equal(new Set(uuids).size, uuids.length);
  }
  assert.equal(fan.optionalCharacteristics.length, otherOptional + 1);
  assert.deepEqual(saved, [[accessory]]);
  assert.match(messages[0], /Removed 3000 duplicate cached characteristics/);
});

test('a clean accessory is not saved again', () => {
  const accessory = restart(newAccessory());
  assert.deepEqual(launchNew(accessory), []);
  assert.deepEqual(launchNew(restart(accessory)), []);
});

test('restarts no longer grow the cache', () => {
  let oldAccessory = newAccessory();
  let newAcc = newAccessory();
  const oldSizes = [];
  const newSizes = [];
  for (let launch = 0; launch < 5; launch++) {
    oldAccessory = restart(oldAccessory);
    launchOld(oldAccessory);
    oldSizes.push(JSON.stringify(Accessory.serialize(oldAccessory)).length);

    newAcc = restart(newAcc);
    launchNew(newAcc);
    newSizes.push(JSON.stringify(Accessory.serialize(newAcc)).length);
  }
  // The old code grows the cache on every launch, which is the bug...
  assert.ok(oldSizes.every((size, i) => i === 0 || size > oldSizes[i - 1]), `old sizes ${oldSizes}`);
  assert.equal(configuredNames(oldAccessory.getService(Service.Fan)), 5);
  // ...and the new code keeps it the same size.
  assert.equal(new Set(newSizes).size, 1, `new sizes ${newSizes}`);
  for (const service of fanAndSlats(newAcc)) {
    assert.equal(configuredNames(service), 1);
  }
});

test('ConfiguredName is set on new and restored services', () => {
  let accessory = newAccessory();
  launchNew(accessory);
  accessory = restart(accessory);
  launchNew(accessory);
  fanAndSlats(accessory).forEach((service, i) => {
    assert.equal(service.getCharacteristic(Characteristic.ConfiguredName).value, names[i]);
  });
});
