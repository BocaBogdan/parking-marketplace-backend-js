import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { AdminSpotService } from './spot.service.js';
import { Spot, SpotStatus } from '../../spot/entities/spot.entity.js';
import { Booking } from '../../booking/entities/booking.entity.js';
import { BuildingMembership } from '../../membership/entities/building-membership.entity.js';
import { StorageService } from '../../storage/storage.service.js';

describe('AdminSpotService', () => {
  let service: AdminSpotService;
  let spot: Partial<Spot> | null;
  const spotRepository = {
    findOneBy: vi.fn(() => Promise.resolve(spot)),
    update: vi.fn(),
  };
  const storage = { delete: vi.fn() };
  const bookingQuery = {
    innerJoinAndMapOne: vi.fn().mockReturnThis(),
    leftJoinAndSelect: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    andWhere: vi.fn().mockReturnThis(),
    orderBy: vi.fn().mockReturnThis(),
    getMany: vi.fn(),
  };
  const bookingRepository = { createQueryBuilder: vi.fn(() => bookingQuery) };

  beforeEach(async () => {
    vi.clearAllMocks();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AdminSpotService,
        { provide: getRepositoryToken(Spot), useValue: spotRepository },
        { provide: getRepositoryToken(Booking), useValue: bookingRepository },
        { provide: getRepositoryToken(BuildingMembership), useValue: {} },
        { provide: StorageService, useValue: storage },
      ],
    }).compile();

    service = module.get(AdminSpotService);
  });

  it("lists the building's bookings that haven't ended, with only which spot", async () => {
    bookingQuery.getMany.mockResolvedValue([
      {
        id: 'k1',
        spotId: 's1',
        driver: { id: 'u1' },
        car: { plate: 'B 12 ABC' },
        spot: { id: 's1', number: 7, underground: true, fileId: 'doc.pdf' },
      },
    ]);

    const bookings = await service.upcomingBookings('b');

    expect(bookingQuery.where).toHaveBeenCalledWith(
      'spot."buildingId" = :buildingId',
      { buildingId: 'b' },
    );
    expect(bookingQuery.andWhere).toHaveBeenCalledWith(
      'booking."endsAt" > now()',
    );
    expect(bookings).toEqual([
      {
        id: 'k1',
        spotId: 's1',
        driver: { id: 'u1' },
        car: { plate: 'B 12 ABC' },
        spot: { id: 's1', number: 7, underground: true },
      },
    ]);
  });

  it('deletes the PDF when confirming', async () => {
    spot = { id: 'spot', fileId: 'doc.pdf' };
    await service.updateStatus('b', 'spot', SpotStatus.CONFIRMED);
    expect(storage.delete).toHaveBeenCalledWith('doc.pdf');
  });

  it('confirms a spot that has no PDF', async () => {
    spot = { id: 'spot', fileId: null };
    await service.updateStatus('b', 'spot', SpotStatus.CONFIRMED);
    expect(storage.delete).not.toHaveBeenCalled();
    expect(spotRepository.update).toHaveBeenCalledWith('spot', {
      status: SpotStatus.CONFIRMED,
      rejectionReason: null,
    });
  });

  it('rejects a spot that has no PDF', async () => {
    spot = { id: 'spot', fileId: null };
    await service.updateStatus(
      'b',
      'spot',
      SpotStatus.REJECTED,
      'Wrong number',
    );
    expect(spotRepository.update).toHaveBeenCalledWith('spot', {
      status: SpotStatus.REJECTED,
      rejectionReason: 'Wrong number',
    });
  });
});
