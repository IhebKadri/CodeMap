/** Entry point of the demo app. */
import { UserService } from './service';
import { formatName } from '@util/format';
import * as fs from 'fs';
import express from 'express';

const svc = new UserService();
export async function boot(): Promise<void> {
  const u = await svc.getUser(1);
  console.log(formatName(u.first, u.last));
}
boot();
