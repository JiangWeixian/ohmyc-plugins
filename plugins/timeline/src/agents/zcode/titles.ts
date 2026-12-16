import { homedir } from 'node:os'
import { join } from 'node:path'
import { sqliteTitles, type TitleReader } from '../../shared/collectors/titles'

export const zcodeTitles: TitleReader = sessions => sqliteTitles(
  sessions, join(homedir(), '.zcode', 'cli', 'db', 'db.sqlite'),
  `SELECT title FROM session
   WHERE id = ? AND parent_id IS NULL AND title_source IN ('generated', 'custom')`,
)
