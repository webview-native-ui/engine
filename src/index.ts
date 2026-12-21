export * from './types.js';
export { fitsClip, projectionAncestors } from './dom/geometry.js';
export * from './dom/placement.js';
export * from './dom/scroll-placement.js';
export { createWebProjectionScope, type WebProjectionScope } from './projection/scope.js';
export * from './projection/web.js';
export * from './dom/scroll-bindings.js';
export type { ProjectionEvents, ProjectionDestination } from './projection/events.js';
export { getOverlayCoordinator, usesOverlayBackdrop, type OverlayChange, type OverlayOptions } from './dom/overlays.js';
export { getUnprojectedVisibility } from './dom/visibility.js';

export { bindSnapshotVisibleArea } from './projection/visible-area.js';

export { bindProjectionPlacement, type ProjectionPlacementBinding } from './projection/placement.js';

export { createWebProjectionSurfaces } from './projection/surfaces.js';

export * from './projection/surface.js';

export { createNativeUpdateQueue, type NativeUpdateSender } from './native/updates.js';

export { pause, resume } from './projection/pause.js';
