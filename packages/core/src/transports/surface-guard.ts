/**
 * Shared check behind `EvaluateOptions.expectedSurfaceId`.
 *
 * @module
 */

import { StagewrightError } from '../errors/registry.js'

/** Reject `expectedSurfaceId` on main-process evaluation, which has no surface. */
export function assertRendererPin(
  transport: string,
  target: 'main' | 'renderer',
  expectedSurfaceId: string | undefined,
): void {
  if (target === 'renderer' || expectedSurfaceId === undefined) return
  throw new StagewrightError(
    'BAD_ARGUMENT',
    'expectedSurfaceId applies to renderer evaluation only.',
    { transport },
  )
}

/** Reject when the resolved active surface is not the one the caller pinned. */
export function assertExpectedSurface(
  transport: string,
  expectedSurfaceId: string | undefined,
  activeSurfaceId: string,
): void {
  if (expectedSurfaceId === undefined || expectedSurfaceId === activeSurfaceId) return
  throw new StagewrightError(
    'SURFACE_NOT_ACTIVE',
    `Surface "${expectedSurfaceId}" is no longer the active surface (active: "${activeSurfaceId}").`,
    { transport, surfaceId: expectedSurfaceId, activeSurfaceId },
  )
}
