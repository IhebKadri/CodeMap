import { formatName } from './util/format.js';
export interface User { first: string; last: string }
export class BaseService { protected log(m: string) { console.log(m); } }
/** Loads users from the database. */
export class UserService extends BaseService {
  async getUser(id: number): Promise<User> {
    this.log('get');
    return { first: 'a', last: formatName('b', 'c') };
  }
  private cache = () => { return this.getUser(2); };
}
export const makeService = () => new UserService();
