export { createNativeUI } from './startup.js';
export { defineNativeUI } from './extensions.js';
export { setVerticalControlAreaPlacement } from './legacy-layout.js';
export { applyFoldStateClasses } from './foldable/fold-state.js';
export type * from './definitions.js';
export type * from './extensions.js';
export type * from './transport.js';
// Low-level entry points retained by host adapters and their integration fixtures.
export { createRuntime } from './runtime.js';
export { createCoveredSnapshots, type CoveredSnapshots } from './shared/covered-snapshot.js';
