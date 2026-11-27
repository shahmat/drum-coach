# Drum Coach

Web app for iPad: records your drumming through the mic, then shows tempo (BPM over the take),
per-hit timing offsets in ms, and a drum tab coloured by timing, with synced playback.

- Static files only; no server code. Must be served over HTTPS for Safari to allow the microphone.
- Takes are stored on the device (IndexedDB). Add to Home Screen so Safari keeps them.
- `analysis.js`: onset detection, drum classification (NNLS on learned band fingerprints),
  tempo + beat tracking, grid fitting. `notation.js`: drum staff via VexFlow (vendor/, MIT, see
  vendor/LICENSE-vexflow.txt). `synth.js`: synthetic drums for the example take and tests.
- Bump `VERSION` in `sw.js` after changing files so installed copies update.
