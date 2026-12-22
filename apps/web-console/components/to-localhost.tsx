'use client';
import { useEffect } from 'react';

/**
 * Passkeys are bound to a host name and do not work on an IP address. Done here because Next turns a
 * server redirect between 127.0.0.1 and localhost into a relative one, which loops.
 */
export function ToLocalhost() {
  useEffect(() => {
    if (window.location.hostname === '127.0.0.1') {
      window.location.replace(window.location.href.replace('//127.0.0.1', '//localhost'));
    }
  }, []);
  return null;
}
