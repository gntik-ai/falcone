import Ajv from 'ajv';
import { readFileSync } from 'node:fs';

export const flowRetryRequestSchema = JSON.parse(readFileSync(new URL('./flow-retry-request.json', import.meta.url), 'utf8'));
export const validateFlowRetryRequest = new Ajv({ strict: false }).compile(flowRetryRequestSchema);
