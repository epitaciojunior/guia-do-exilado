'use strict';
// Runs in its own utility process: decodes one alert sound from the game's own FMOD bank with the game's own fmod.dll.
// Nothing is copied to disk; a native crash here never takes the app down.
const fs = require('node:fs');
const path = require('node:path');

const BANK = path.join('FMOD', 'Desktop', 'Four_ItemFilter.bank');
const HEAD_BYTES = 1 << 20;
const EXINFO_SIZE = 224;
const FMOD_2D = 0x8;
const FMOD_CREATESAMPLE = 0x100;
const FMOD_OUTPUT_NOSOUND = 2;
const FMOD_TIMEUNIT_PCMBYTES = 4;
const FMOD_FORMAT_PCM16 = 2;
const FMOD_FORMAT_PCMFLOAT = 5;
// FMOD only checks major.minor of the header version; the patch tried first is the one PoE2 ships.
const VERSIONS = [0x00020311, 0x00020300, 0x00020200, 0x00020400];

function api(dir) {
  const koffi = require('koffi');
  const libName = process.platform === 'win32' ? 'fmod.dll' : 'libfmod.so';
  const lib = koffi.load(path.join(dir, libName));
  const f = (s) => lib.func(s);
  return {
    koffi,
    create: f('int FMOD_System_Create(_Out_ void **sys, uint32 ver)'),
    setOutput: f('int FMOD_System_SetOutput(void *sys, int out)'),
    init: f('int FMOD_System_Init(void *sys, int ch, uint32 flags, void *extra)'),
    createSound: f('int FMOD_System_CreateSound(void *sys, const char *name, uint32 mode, void *exinfo, _Out_ void **sound)'),
    release: f('int FMOD_System_Release(void *sys)'),
    numSub: f('int FMOD_Sound_GetNumSubSounds(void *s, _Out_ int *n)'),
    getSub: f('int FMOD_Sound_GetSubSound(void *s, int i, _Out_ void **sub)'),
    getName: f('int FMOD_Sound_GetName(void *s, _Out_ uint8_t *name, int len)'),
    getLength: f('int FMOD_Sound_GetLength(void *s, _Out_ uint32 *len, uint32 unit)'),
    getFormat: f('int FMOD_Sound_GetFormat(void *s, _Out_ int *type, _Out_ int *fmt, _Out_ int *ch, _Out_ int *bits)'),
    getDefaults: f('int FMOD_Sound_GetDefaults(void *s, _Out_ float *freq, _Out_ int *prio)'),
    lock: f('int FMOD_Sound_Lock(void *s, uint32 off, uint32 len, _Out_ void **p1, _Out_ void **p2, _Out_ uint32 *l1, _Out_ uint32 *l2)'),
    unlock: f('int FMOD_Sound_Unlock(void *s, void *p1, void *p2, uint32 l1, uint32 l2)'),
  };
}

function fsbOffset(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const head = Buffer.alloc(HEAD_BYTES);
    const read = fs.readSync(fd, head, 0, HEAD_BYTES, 0);
    return head.subarray(0, read).indexOf('FSB5');
  } finally {
    fs.closeSync(fd);
  }
}

// 16-bit PCM WAV: half the size of the float samples FMOD hands out.
function toWav(pcm, format, channels, rate) {
  const frames = format === FMOD_FORMAT_PCMFLOAT ? pcm.length / 4 : pcm.length / 2;
  const data = Buffer.alloc(frames * 2);
  for (let i = 0; i < frames; i++) {
    const v = format === FMOD_FORMAT_PCMFLOAT ? Math.max(-1, Math.min(1, pcm.readFloatLE(i * 4))) * 32767 : pcm.readInt16LE(i * 2);
    data.writeInt16LE(Math.round(v), i * 2);
  }
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + data.length, 4);
  h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(channels, 22);
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * channels * 2, 28);
  h.writeUInt16LE(channels * 2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

function createSystem(a) {
  for (const version of VERSIONS) {
    const out = [null];
    if (a.create(out, version) === 0) return out[0];
  }
  throw new Error('fmod-version');
}

function readSample(a, sub) {
  const type = [0], format = [0], channels = [0], bits = [0], rate = [0], prio = [0], bytes = [0];
  a.getFormat(sub, type, format, channels, bits);
  a.getDefaults(sub, rate, prio);
  a.getLength(sub, bytes, FMOD_TIMEUNIT_PCMBYTES);
  if (format[0] !== FMOD_FORMAT_PCMFLOAT && format[0] !== FMOD_FORMAT_PCM16) throw new Error('format');
  const p1 = [null], p2 = [null], l1 = [0], l2 = [0];
  if (a.lock(sub, 0, bytes[0], p1, p2, l1, l2) !== 0) throw new Error('lock');
  try {
    const pcm = Buffer.from(a.koffi.decode(p1[0], a.koffi.array('uint8', l1[0])));
    return toWav(pcm, format[0], channels[0], Math.round(rate[0]));
  } finally {
    a.unlock(sub, p1[0], p2[0], l1[0], l2[0]);
  }
}

function decode(dir, id) {
  const bank = path.join(dir, BANK);
  const offset = fsbOffset(bank);
  if (offset < 0) throw new Error('bank');
  const a = api(dir);
  const sys = createSystem(a);
  try {
    if (a.setOutput(sys, FMOD_OUTPUT_NOSOUND) !== 0 || a.init(sys, 4, 0, null) !== 0) throw new Error('init');
    const exinfo = Buffer.alloc(EXINFO_SIZE);
    exinfo.writeInt32LE(EXINFO_SIZE, 0);
    exinfo.writeUInt32LE(offset, 8);
    const sound = [null];
    if (a.createSound(sys, bank, FMOD_2D | FMOD_CREATESAMPLE, exinfo, sound) !== 0) throw new Error('open');
    const want = 'AlertSound_' + String(id).padStart(2, '0');
    const count = [0];
    a.numSub(sound[0], count);
    for (let i = 0; i < count[0]; i++) {
      const sub = [null];
      if (a.getSub(sound[0], i, sub) !== 0) continue;
      const name = Buffer.alloc(64);
      a.getName(sub[0], name, name.length);
      if (name.toString('latin1').split('\0')[0] === want) return readSample(a, sub[0]);
    }
    throw new Error('missing');
  } finally {
    a.release(sys);
  }
}

process.parentPort.once('message', (e) => {
  const { dir, id } = e.data || {};
  try {
    const wav = decode(String(dir), Number(id));
    process.parentPort.postMessage({ wav });
  } catch (err) {
    process.parentPort.postMessage({ error: String((err && err.message) || 'error') });
  }
});
