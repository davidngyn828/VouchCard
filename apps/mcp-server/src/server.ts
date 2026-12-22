import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { loadConfig, serverFactory } from './app';

// Loaded before serving, so that a mistake in the settings stops the server with a plain message.
const config = loadConfig(process.env);
serveStdio(serverFactory(config));
