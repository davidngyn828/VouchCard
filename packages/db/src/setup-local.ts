/** Prepare a local development database: migrations and the local passwords. */
import { setupTestDatabase } from './testing';

await setupTestDatabase();
console.log('The local database is migrated and its service roles can sign in.');
