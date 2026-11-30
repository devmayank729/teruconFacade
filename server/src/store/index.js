import { env } from '../config.js';
import { MemoryStore } from './memory.js';
import { MongoStore } from './mongo.js';

export function createStore() {
  const uri = env('MONGO_URI');
  return uri ? new MongoStore(uri, env('MONGO_DB')) : new MemoryStore();
}

export { MemoryStore, MongoStore };
