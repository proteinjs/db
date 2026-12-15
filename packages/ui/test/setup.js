// A browser gives every page a text encoder and a text decoder. The jsdom test environment gives neither, and
// react-router makes an encoder while its main file loads, so a test file that imports the router needs them
// before its imports run. Node's own are the classes a browser has.
const { TextEncoder, TextDecoder } = require('util');
globalThis.TextEncoder ??= TextEncoder;
globalThis.TextDecoder ??= TextDecoder;
