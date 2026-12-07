import { Controller, Get, Param, UseGuards } from '@nestjs/common';
import { AdminSpotService } from './spot.service.js';
import { AuthGuard } from '../../auth/auth.guard.js';
import { BuildingAccessGuard } from '../../auth/building-access.guard.js';

/** The building's reservations as its admins see them; read only */
@UseGuards(AuthGuard, BuildingAccessGuard)
@Controller('admin/:buildingId/booking')
export class AdminBookingController {
  constructor(private readonly adminSpotsService: AdminSpotService) {}

  /** Bookings of the building's spots that haven't ended: in progress and upcoming */
  @Get()
  upcoming(@Param('buildingId') buildingId: string) {
    return this.adminSpotsService.upcomingBookings(buildingId);
  }
}
