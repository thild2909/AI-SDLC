// @ts-nocheck
import { Controller, Get, Post } from '@nestjs/common';

@Controller('admin')
export class AdminController {
  @Get('stats/:day')
  stats() { return {}; }

  @Post()
  create() { return {}; }
}
