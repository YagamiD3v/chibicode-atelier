// Source is passed as data, never interpolated into HTML or JavaScript.
(() => {
  let source = null;
  let bundle = null;
  let started = false;
  let failed = false;
  const editor = new URLSearchParams(location.search).get('mode') === 'editor';
  const send = (type, extra = {}) => parent.postMessage({ type, ...extra }, location.origin);
  miniquad_add_plugin({
    name: 'chibicode_editor', version: 1,
    register_plugin(imports) {
      imports.env.chibicode_source_len = () => source === null ? -1 : source.length;
      imports.env.chibicode_source_copy = (pointer) => {
        if (source !== null) new Uint8Array(wasm_memory.buffer, pointer, source.length).set(source);
      };
      imports.env.chibicode_bundle_len = () => bundle === null ? -1 : bundle.length;
      imports.env.chibicode_bundle_copy = (pointer) => {
        if (bundle !== null) new Uint8Array(wasm_memory.buffer, pointer, bundle.length).set(bundle);
      };
      imports.env.chibicode_report_error = (pointer, length) => {
        failed = true;
        send('chibicode:error', { message: new TextDecoder().decode(new Uint8Array(wasm_memory.buffer, pointer, length)) });
      };
      imports.env.chibicode_report_log = (level, pointer, length) => {
        send('chibicode:log', {
          source: 'preview',
          level: String.fromCharCode(level),
          message: new TextDecoder().decode(new Uint8Array(wasm_memory.buffer, pointer, length))
        });
      };
      imports.env.chibicode_pico_profile = () => 1;
      imports.env.chibicode_report_memory = (live, peak, limit, collections, failures) => {
        send('chibicode:memory', { live, peak, limit, collections, failures, profile: 'pico' });
      };
    }
  });
  function start() {
    if (started) return;
    started = true;
    // The legacy loader logs rejected compilation/instantiation promises.
    const originalError = console.error;
    console.error = (...args) => {
      originalError.apply(console, args);
      failed = true;
      send('chibicode:error', { message: args.map(String).join(' ') });
    };
    load('chibicode.wasm');
    const timer = setInterval(() => {
      if (failed) { clearInterval(timer); return; }
      if (typeof wasm_exports !== 'undefined' && wasm_exports.memory) {
        clearInterval(timer);
        send('chibicode:running');
      }
    }, 50);
  }
  window.chibicodeStart = () => {
    if (!editor) { start(); return; }
    window.addEventListener('message', (event) => {
      if (event.origin !== location.origin || event.source !== parent || started) return;
      if (event.data?.type !== 'chibicode:run' || typeof event.data.source !== 'string') return;
      source = new TextEncoder().encode(event.data.source);
      bundle = event.data.bundle instanceof Uint8Array ? event.data.bundle : null;
      start();
    });
    send('chibicode:ready');
  };
})();
