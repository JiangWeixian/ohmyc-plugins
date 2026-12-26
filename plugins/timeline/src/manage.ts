import { runDoctor, runInstall, runSync, runUninstall } from './maintenance'

const actions = new Map([
  ['install', runInstall],
  ['uninstall', runUninstall],
  ['sync', runSync],
  ['doctor', runDoctor],
])
const action = actions.get(process.argv[2])
if (action && process.argv.length === 3) {
  action().catch((error) => {
    console.error(error.message)
    process.exitCode = 1
  })
} else {
  console.log('Usage: node dist/maintenance.mjs <install|uninstall|sync|doctor>')
  if (process.argv[2] !== '--help') process.exitCode = 1
}
