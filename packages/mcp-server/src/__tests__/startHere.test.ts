import { InMemorySpaceStore } from '@vellum/core';
import { onTestFinished } from 'vitest';
import { startHereScenarios } from './startHereScenarios.js';

startHereScenarios(() => {
  const store = new InMemorySpaceStore();
  onTestFinished(() => store.close());
  return store;
});
