import { UserService } from '../src/service';
export function testService() { return new UserService().getUser(1); }
