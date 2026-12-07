import { Module } from '@nestjs/common';
import { AdminSpotService } from './spot.service.js';
import { AdminSpotController } from './spot.controller.js';
import { AdminBookingController } from './booking.controller.js';
import { SpotModule } from '../../spot/spot.module.js';
import { StorageModule } from '../../storage/storage.module.js';

@Module({
  imports: [SpotModule, StorageModule],
  controllers: [AdminSpotController, AdminBookingController],
  providers: [AdminSpotService],
})
export class AdminSpotModule {}
