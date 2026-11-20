'use strict';

const { spawn } = require('node:child_process');

const { planLaunch } = require('./launch');

/**
 * Launch a program. Always shell:false -- arguments are passed as an array and
 * never interpreted by a shell, so content from URLs or the manifest can never
 * be executed as a command.
 *
 * The actual launch strategy (direct exec / hand off to node / powershell) is
 * decided by launch.planLaunch, so .js files also run on Windows while
 * .cmd/.bat files are explicitly rejected.
 *
 * @returns {import('node:child_process').ChildProcess & {launchPlan?: object}}
 */
function spawnProgram(binPath, args = [], opts = {}) {
  const { stdio = 'inherit', env, cwd, windowsHide = true, detached = false } = opts;

  const plan = planLaunch(binPath, args, opts);

  const child = spawn(plan.command, plan.args, {
    stdio,
    cwd,
    detached,
    windowsHide,
    shell: false,
    env: env ? { ...process.env, ...env } : process.env,
  });

  // Makes it easy to debug exactly what launched this
  child.launchPlan = plan;
  return child;
}

/** Wait for the child process to exit; returns { code, signal } */
function waitFor(child) {
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
}

/**
 * Launch and wait (one-shot execution).
 * When killed by a signal, convert it to 128 + signal following shell
 * convention, so it can be used directly as an exit code.
 */
async function runProgram(binPath, args = [], opts = {}) {
  const child = spawnProgram(binPath, args, opts);
  const { code, signal } = await waitFor(child);

  if (signal) {
    const { constants } = require('node:os');
    return { code: 128 + (constants.signals[signal] || 0), signal };
  }
  return { code: code ?? 0, signal: null };
}

/** Forward SIGINT/SIGTERM to the child process so Ctrl-C reaches the program properly */
function forwardSignals(child) {
  const handlers = new Map();
  for (const signal of ['SIGINT', 'SIGTERM']) {
    const handler = () => {
      try {
        child.kill(signal);
      } catch {
        /* already exited */
      }
    };
    handlers.set(signal, handler);
    process.on(signal, handler);
  }

  return () => {
    for (const [signal, handler] of handlers) process.off(signal, handler);
  };
}

module.exports = { spawnProgram, waitFor, runProgram, forwardSignals };
