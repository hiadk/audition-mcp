#!/usr/bin/env node
/*
 * Stand-in for Adobe Audition, for trying the server without the real application:
 *
 *     node test/simulator.mjs
 *
 * It listens exactly like the bridge panel does, so Claude / ChatGPT / "doctor" all connect to it.
 * Behind it is a small in-memory model of Audition's scripting interface - no audio is processed.
 */
import { startAudition } from './harness.mjs';

const sim = startAudition({ home: process.env.AUDITION_MCP_HOME || undefined, port: process.env.AUDITION_MCP_PORT ? Number(process.env.AUDITION_MCP_PORT) : undefined });
setTimeout(() => {
  const s = sim.bridge.status();
  process.stdout.write(`Simulated Audition ${s.appVersion} - bridge ${s.phase} on 127.0.0.1:${s.port} (data folder ${s.home})\nStop with Ctrl+C.\n`);
}, 300);
process.on('SIGINT', () => { sim.stop(); process.exit(0); });
