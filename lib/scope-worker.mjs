// Measures the backup range off the engine's event loop. The panel opens at
// once and fills the numbers in when this thread answers; the walk is far too
// slow to run inside an invoke handler on a phone.
import { parentPort, workerData } from 'node:worker_threads'
import { measureScope } from './index.js'

const value = measureScope(workerData.home)
parentPort.postMessage(value)
