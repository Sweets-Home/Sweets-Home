import type { NextConfig } from 'next';

const config: NextConfig = {
  agentRules: false,
  devIndicators: false,
  transpilePackages: ['@sah/contracts', '@sah/domain', '@sah/i18n'],
  async redirects() {
    return [{ source: '/', destination: '/en', permanent: false }];
  },
};

export default config;
