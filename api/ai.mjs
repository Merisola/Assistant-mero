import { handleAI } from '../server/aiProxy.mjs';

export function GET(request) { return handleAI(request); }
export function POST(request) { return handleAI(request); }
