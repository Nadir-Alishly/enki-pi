#!/usr/bin/env node
// A stand-in for docker: remembers containers, networks and images in a file, logs every call, and runs `exec` on the host,
// which is enough to see what the container would be asked to do.
import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'

const file = process.env.FAKE_DOCKER_STATE
const args = process.argv.slice(2)
appendFileSync(`${file}.log`, `${JSON.stringify(args)}\n`)
const state = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { containers: {}, networks: [], images: [] }
const save = () => writeFileSync(file, JSON.stringify(state))
const [group, command] = args
const after = flag => args[args.indexOf(flag) + 1]

if (group === 'image' && command === 'inspect') process.exit(state.images.includes(args[2]) ? 0 : 1)
if (group === 'build') { state.images.push(after('-t')); save(); process.exit(0) }
if (group === 'tag') { state.images.push(args[2]); save(); process.exit(0) }
if (group === 'network') {
  if (command === 'create') state.networks.push(args.at(-1))
  if (command === 'rm') state.networks = state.networks.filter(name => name !== args.at(-1))
  save()
  process.exit(command === 'inspect' && !state.networks.includes(args.at(-1)) ? 1 : 0)
}
if (group === 'run') { state.containers[after('--name')] = true; save(); process.exit(0) }
if (group === 'start') { state.containers[args[1]] = true; save(); process.exit(0) }
if (group === 'rm') { delete state.containers[args.at(-1)]; save(); process.exit(0) }
if (group === 'inspect') {
  const name = args.at(-1)
  if (!(name in state.containers)) process.exit(1)
  console.log(String(state.containers[name]))
  process.exit(0)
}
if (group === 'exec') {
  const env = { ...process.env }
  let cwd
  let index = 1
  for (; index < args.length; index++) {
    if (args[index] === '-w') cwd = args[++index]
    else if (args[index] === '-e') { const [key, ...value] = args[++index].split('='); env[key] = value.join('=') }
    else if (args[index] === '-i' || args[index] === '-d') continue
    else break
  }
  const [, ...command] = args.slice(index) // The first word is the container.
  const result = spawnSync(command[0], command.slice(1), { cwd, env, stdio: 'inherit' })
  process.exit(result.status ?? 1)
}
process.exit(0)
