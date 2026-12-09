const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {HeatpumpAccessory} = require('../dist/platformAccessory');
const {FujitsuPlatformPlugin} = require('../dist/platform');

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

// Holds no token file, so the platform's FGLair client starts without tokens.
const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'fglair-configured-name-'));
process.on('exit', () => fs.rmSync(storage, {recursive: true, force: true}));

// The real platform with a stub Homebridge API. With no config, discovery stops at the
// missing-setting check, so finishLaunching() runs only the code before discovery.
function platform() {
  const saved = [];
  const messages = [];
  let didFinishLaunching;
  const plugin = new FujitsuPlatformPlugin(
    {...log, info: (...args) => messages.push(args.join(' '))},
    {},
    {
      hap,
      on: (event, callback) => {
        if (event === 'didFinishLaunching') {
          didFinishLaunching = callback;
        }
      },
      user: {storagePath: () => storage},
      // Records each save as the UUIDs of the accessories passed, so failures print short.
      updatePlatformAccessories: accessories => saved.push(accessories.map(accessory => accessory.UUID)),
    },
  );
  return {plugin, saved, messages, finishLaunching: () => didFinishLaunching()};
}

const deviceInfo = {dsn: 'test-dsn', product_name: 'Fujitsu', model: 'test-model', sw_version: '1.0'};
const deviceProperties = [{property: {name: 'device_name', value: 'Fujitsu Mini Split'}}];

// Runs the real HeatpumpAccessory constructor without starting its polling timers.
function heatpump(plugin, accessory) {
  const realSetInterval = global.setInterval;
  global.setInterval = () => {};
  try {
    return new HeatpumpAccessory(plugin, accessory, deviceInfo, deviceProperties);
  } finally {
    global.setInterval = realSetInterval;
  }
}

// Homebridge saves accessories with Accessory.serialize and restores them with deserialize.
const restart = accessory => Accessory.deserialize(JSON.parse(JSON.stringify(Accessory.serialize(accessory))));

const configuredNames = service =>
  service.optionalCharacteristics.filter(c => c.UUID === Characteristic.ConfiguredName.UUID).length;

function newAccessory(dsn = 'test-dsn') {
  const accessory = new Accessory('Fujitsu Mini Split', uuid.generate(dsn));
  accessory.addService(Service.Thermostat);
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

// What the plugin does now on every launch: Homebridge restores the cached accessory,
// launching finishes, then the accessory handler names the services.
function launchNew(accessory) {
  const {plugin, saved, finishLaunching} = platform();
  plugin.configureAccessory(accessory);
  finishLaunching();
  heatpump(plugin, accessory);
  return saved;
}

// Adds what years of restarts under 1.1.0 left in the cache, then restarts.
function bloat(accessory, copies = 1000) {
  launchOld(accessory);
  for (const service of fanAndSlats(accessory)) {
    for (let i = 0; i < copies; i++) {
      service.addOptionalCharacteristic(Characteristic.ConfiguredName);
    }
  }
  return restart(accessory);
}

test('a cached accessory bloated by old versions is cleaned and saved once', () => {
  const accessory = bloat(newAccessory());
  const fan = accessory.getService(Service.Fan);
  assert.equal(configuredNames(fan), 1001);
  const otherOptional = fan.optionalCharacteristics.length - 1001;

  const {plugin, saved, messages, finishLaunching} = platform();
  plugin.configureAccessory(accessory);

  for (const service of fanAndSlats(accessory)) {
    assert.equal(configuredNames(service), 1);
    const uuids = service.optionalCharacteristics.map(c => c.UUID);
    assert.equal(new Set(uuids).size, uuids.length);
  }
  assert.equal(fan.optionalCharacteristics.length, otherOptional + 1);
  assert.ok(messages.some(message => /Removed 3000 duplicate cached characteristics/.test(message)), messages.join('\n'));
  // Homebridge writes the whole cache on every save, so nothing is saved until launching finishes.
  assert.deepEqual(saved, []);
  finishLaunching();
  assert.deepEqual(saved, [[accessory.UUID]]);
  finishLaunching();
  assert.deepEqual(saved, [[accessory.UUID]]);
});

test('every cached accessory is cleaned, even one discovery will not match, in a single save', () => {
  const current = bloat(newAccessory('current-dsn'));
  const leftover = bloat(newAccessory('old-dsn'), 10);
  const clean = restart(newAccessory('clean-dsn'));

  const {plugin, saved, finishLaunching} = platform();
  for (const accessory of [current, leftover, clean]) {
    plugin.configureAccessory(accessory);
  }
  // No config, so discovery fails and no HeatpumpAccessory is ever built.
  finishLaunching();

  assert.deepEqual(saved, [[current.UUID, leftover.UUID]]);
  for (const accessory of [current, leftover]) {
    for (const service of fanAndSlats(accessory)) {
      assert.equal(configuredNames(service), 1);
    }
  }
});

test('a new accessory declares every characteristic it sets', () => {
  const {plugin} = platform();
  const accessory = new Accessory('Fujitsu Mini Split', uuid.generate('new-dsn'));
  // HAP warns "Characteristic not in required or optional characteristic section" for undeclared ones.
  // (The stub device has no temperatures, so HAP's out-of-range warnings are expected and ignored.)
  const warnings = [];
  accessory.on('characteristic-warning', warning => {
    if (/not in required or optional/.test(warning.message)) {
      warnings.push(`${warning.originatorChain.join(' > ')}: ${warning.message}`);
    }
  });
  heatpump(plugin, accessory);
  assert.deepEqual(warnings, []);

  const thermostat = accessory.getService(Service.Thermostat);
  assert.equal(configuredNames(thermostat), 1);
  assert.equal(thermostat.getCharacteristic(Characteristic.ConfiguredName).value, 'Heatpump');
  const restored = restart(accessory);
  launchNew(restored);
  assert.equal(configuredNames(restored.getService(Service.Thermostat)), 1);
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
