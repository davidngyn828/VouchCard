export const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ?? 'postgres://vouch_owner:vouch_owner_local@127.0.0.1:54329/vouchcard';
export const APP_URL =
  process.env.DATABASE_URL ?? 'postgres://vouch_app:vouch_app_local@127.0.0.1:54329/vouchcard';
