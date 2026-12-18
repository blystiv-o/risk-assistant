#!/usr/bin/env node

import { App } from 'aws-cdk-lib';
import { RiskAssistantStack } from '../lib/risk-assistant-stack';

const app = new App();

new RiskAssistantStack(app, 'RiskAssistantDev', {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION ?? 'eu-central-1',
  },
});
