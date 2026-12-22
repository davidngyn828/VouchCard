import { PORTS, type Ports } from '../src/settings';

/** Away from the real ports, so that a test can run beside a system you have open. */
export const testPorts = Object.fromEntries(
  Object.entries(PORTS).map(([name, port]) => [name, name === 'console' ? 4800 : port + 800]),
) as Ports;
