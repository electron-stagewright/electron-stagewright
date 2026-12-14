// Angular fixture entry. zone.js must load first (Angular's change detection hooks it),
// and @angular/compiler must be present for JIT compilation of the component template
// (this is a no-CLI, no-AOT build — Rolldown only transpiles the decorators). Bundled to
// dist/renderer.js by build-fixtures.mjs.
import 'zone.js'
import '@angular/compiler'

import { provideZoneChangeDetection } from '@angular/core'
import { bootstrapApplication } from '@angular/platform-browser'

import { AppComponent } from './app.component'

// Angular 21 bootstraps zoneless by default; opt back into zone.js change detection.
bootstrapApplication(AppComponent, { providers: [provideZoneChangeDetection()] }).catch(
  (err: unknown) => {
    console.error(err)
  },
)
