export interface AccountOptions {
  auth?: 0 | 1 | '0' | '1' | 'true' | 'false' | boolean;
  status?: string;
  exp_date?: string | null;
  is_trial?: '0' | '1';
  active_cons?: string | number;
  max_connections?: string | number;
  allowed_output_formats?: string[] | string;
}

export function accountInfo(origin: string, account: AccountOptions | undefined) {
  if (!account) {
    return {
      user_info: { auth: 1, status: 'Active', allowed_output_formats: ['ts', 'm3u8'] },
      server_info: { timezone: 'Etc/GMT-2', timestamp_now: 1709985600, time_now: '2024-03-09 14:00:00' },
    };
  }
  const host = new URL(origin);
  return {
    user_info: {
      auth: 1, status: 'Active', exp_date: '1893456000', is_trial: '0', created_at: '1709900000',
      active_cons: '1', max_connections: '3', message: 'Account 1', allowed_output_formats: ['ts', 'm3u8'],
      ...account,
    },
    server_info: {
      url: host.hostname, port: host.port, https_port: '0', server_protocol: 'http', rtmp_port: '1935',
      timezone: 'Etc/UTC', timestamp_now: 1709985600, time_now: '2024-03-09 12:00:00',
    },
  };
}
