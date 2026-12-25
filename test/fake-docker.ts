#!/usr/bin/env node
// Stands for docker, with one container that a test creates when it wants, as a slow Docker does.
// FAKE_DOCKER is a folder. `asked` appears with docker run, and `created` is the container.
// While there is an `errors` file, that many questions about the container fail.
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const file = (name: string) => join(process.env.FAKE_DOCKER!, name)
const [command, ...rest] = process.argv.slice(2)
if (command === 'run') {
  writeFileSync(file('asked'), '')
  setInterval(() => {}, 1000)
}
if (command === 'ps' && existsSync(file('created'))) {
  const states = rest.filter((word) => word.startsWith('status='))
  const errors = existsSync(file('errors')) ? Number(readFileSync(file('errors'), 'utf8')) : 0
  if (states.length && errors) {
    writeFileSync(file('errors'), String(errors - 1))
    process.exit(1)
  }
  if (!states.length || states.includes('status=created')) console.log('c0ffee')
}
if (command === 'rm') rmSync(file('created'))
