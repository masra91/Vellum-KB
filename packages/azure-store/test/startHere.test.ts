import { startHereScenarios } from '../../mcp-server/src/__tests__/startHereScenarios.js';
import { AzureSpaceStore } from '../src/index.js';
import { emulator } from './emulator.js';

const clients = emulator();
startHereScenarios(() => new AzureSpaceStore(clients));
