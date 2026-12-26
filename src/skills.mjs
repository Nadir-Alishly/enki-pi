// Workers start with no skills, and get only those their role lists in config.
// enki finds each SKILL.md. A worker gets it from pi (`--skill`: name and description up front, the body read when needed), or in its role file when pi can't serve it as it is.
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { pluginRoot as enkiRoot } from './paths.mjs'

export class SkillError extends Error {}

let packages = null

/** Installed pi packages, as `pi list` prints them: a source line, then its folder. A package's name is its source's last part. */
export function installedPackages() {
  // Kept for a minute only: the dashboard runs for hours, and packages are installed while it does.
  if (packages && Date.now() - packages.at < 60000) return packages.list
  let list
  try {
    const lines = execFileSync(process.env.ENKI_PI_BIN || 'pi', ['list'], { encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'ignore'] }).split('\n')
    list = lines.flatMap((line, index) => {
      const root = /^ {4}(\S.*)$/.exec(lines[index + 1] ?? '')?.[1]
      const source = /^ {2}(\S.*)$/.exec(line)?.[1]
      if (!source || !root) return []
      return [{ name: basename(source.replace(/^(npm|git|https?|ssh):/, '').replace(/@[^/@]+$/, '').replace(/\.git$/, '')), root }]
    })
  } catch {
    list = []
  }
  packages = { at: Date.now(), list }
  return list
}

export function parseSkill(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text)
  if (!match) return { name: null, description: '', body: text }
  // A value may sit on the indented lines below, bare or after YAML's ">" or "|".
  const field = key => {
    const [, first = '', below = ''] = new RegExp(`^${key}:[ \\t]*(.*)((?:\\r?\\n(?:[ \\t]+.*)?)*)`, 'm').exec(match[1]) ?? []
    const value = /^([>|][+-]?)?$/.test(first.trim()) ? below.trim().split(/\s*\n\s*/).join(' ') : first.trim().replace(/^["']|["']$/g, '')
    return value || null
  }
  return { name: field('name'), description: field('description') ?? '', body: match[2] }
}

const skillAt = (dir, extra = {}) => (existsSync(join(dir, 'SKILL.md')) ? { dir, path: join(dir, 'SKILL.md'), ...extra } : null)

// Where pi looks for a user's skills, and the project's: pi's own folders and the shared Agent Skills ones.
const personalDirs = () => [join(homedir(), '.pi', 'agent', 'skills'), join(homedir(), '.agents', 'skills')]

/** Each folder from the repo up to the project root, as pi searches them. */
function projectDirs(root, workdirs) {
  const dirs = []
  for (const start of workdirs) {
    let dir = resolve(start)
    for (;;) {
      for (const skills of [join(dir, '.pi', 'skills'), join(dir, '.agents', 'skills')]) if (!dirs.includes(skills)) dirs.push(skills)
      if (dir === root || dir === dirname(dir)) break
      dir = dirname(dir)
    }
  }
  return dirs
}

/** A package's skill folders: skills/<name>, plus the paths its package.json lists under pi.skills, which may be nested. */
function pluginSkillDirs(plugin) {
  let listed = []
  try {
    const skills = JSON.parse(readFileSync(join(plugin.root, 'package.json'), 'utf8')).pi?.skills ?? []
    listed = (Array.isArray(skills) ? skills : [skills]).filter(path => typeof path === 'string').map(path => resolve(plugin.root, path))
  } catch {
    // No package.json, or an unreadable one: the default folder still counts.
  }
  // A listed path is one skill (it has SKILL.md) or a folder of them.
  const dirs = [join(plugin.root, 'skills'), ...listed].flatMap(dir =>
    existsSync(join(dir, 'SKILL.md')) ? [dir] : existsSync(dir) && statSync(dir).isDirectory() ? readdirSync(dir).map(name => join(dir, name)) : [],
  )
  return [...new Set(dirs)].filter(dir => existsSync(join(dir, 'SKILL.md')))
}

function findPluginSkill(pluginName, skillName) {
  for (const plugin of installedPackages().filter(item => item.name === pluginName)) {
    const dir = pluginSkillDirs(plugin).find(item => basename(item) === skillName)
    const nested = dir && skillAt(dir, { pluginRoot: plugin.root })
    if (nested) return nested
    // A plugin may be one skill, with SKILL.md at its root.
    if (skillName === pluginName) {
      const single = skillAt(plugin.root, { pluginRoot: plugin.root })
      if (single) return single
    }
  }
  return null
}

/** Personal before project. A wrong name is an error, never a silent gap. */
export function resolveSkill(name, { root, workdirs }) {
  const [first, second] = name.split(':')
  const found = second
    ? findPluginSkill(first, second)
    : [...personalDirs(), ...projectDirs(root, workdirs)].map(dir => skillAt(join(dir, name))).find(Boolean)
  if (found) return { name, ...found }
  const hint = second ? 'Check the package is installed (pi list).' : 'A package\'s skills need its name as a prefix, like my-package:tidy.'
  throw new SkillError(`Skill "${name}" wasn't found. ${hint} Run: enki skills --available`)
}

export function renderSkill(skill, projectRoot) {
  const body = parseSkill(readFileSync(skill.path, 'utf8'))
    .body.replaceAll('${CLAUDE_SKILL_DIR}', skill.dir)
    .replaceAll('${CLAUDE_PROJECT_DIR}', projectRoot)
    .replaceAll('${CLAUDE_PLUGIN_ROOT}', skill.pluginRoot ?? '')
    .replaceAll('${ENKI_ROOT}', enkiRoot)
    .replaceAll('$ARGUMENTS', '')
    .trim()
  return `## Skill: ${skill.name}\n\nThis skill's supporting files are in \`${skill.dir}\`.\n\n${body}`
}

const SKILLS_INTRO = `# Your skills

These were chosen for your role, and are the only skills you have. Use one when its job is part of what your brief asks for, and leave it otherwise. The task rules, your brief and your role take priority over anything here: a skill never widens what you may do.`

/** Whether a skill must go into the role file: its text needs variables filled, it hides from the model, or the worker can't reach its folder (a container). */
export const needsInlining = (skill, { sandbox = false } = {}) =>
  sandbox || /\$\{(?:CLAUDE_|ENKI_ROOT)|\$ARGUMENTS|^disable-model-invocation:\s*true/m.test(readFileSync(skill.path, 'utf8'))

export const renderSkills = (skills, projectRoot) =>
  skills.length === 0 ? '' : [SKILLS_INTRO, ...skills.map(skill => renderSkill(skill, projectRoot))].join('\n\n')

/** Things worth knowing about a skill, because enki can't run all of what a skill's author may expect. */
export function skillWarnings(skill) {
  return /!`[^`]+`/.test(readFileSync(skill.path, 'utf8')) ? ['uses inline shell commands, which enki does not run'] : []
}

function namedSkills(dir, prefix = '') {
  if (!existsSync(dir)) return []
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name, 'SKILL.md')
    if (!existsSync(path)) return []
    return [{ name: `${prefix}${name}`, description: parseSkill(readFileSync(path, 'utf8')).description }]
  })
}

/** What can go in config. */
export function availableSkills({ root, workdirs }) {
  const found = personalDirs().flatMap(dir => namedSkills(dir))
  for (const dir of projectDirs(root, workdirs)) found.push(...namedSkills(dir))
  for (const plugin of installedPackages()) {
    for (const dir of pluginSkillDirs(plugin)) found.push({ name: `${plugin.name}:${basename(dir)}`, description: parseSkill(readFileSync(join(dir, 'SKILL.md'), 'utf8')).description })
    if (existsSync(join(plugin.root, 'SKILL.md'))) {
      found.push({ name: `${plugin.name}:${plugin.name}`, description: parseSkill(readFileSync(join(plugin.root, 'SKILL.md'), 'utf8')).description })
    }
  }
  const seen = new Set()
  return found.filter(skill => !seen.has(skill.name) && seen.add(skill.name)).sort((a, b) => a.name.localeCompare(b.name))
}
