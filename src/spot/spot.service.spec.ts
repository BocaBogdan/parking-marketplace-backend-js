import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { SpotService } from './spot.service.js';
import { Schedule } from './schedule/entities/schedule.entity.js';
import { Booking } from '../booking/entities/booking.entity.js';
import { BuildingMembership } from '../membership/entities/building-membership.entity.js';
import { StorageService } from '../storage/storage.service.js';
import { ownsSpotSql } from './ownership.js';
import { FeatureFlagService } from '../feature-flag/feature-flag.service.js';
import type { UpdateSpotDto } from './dto/update-spot.dto.js';
import { Spot, SpotStatus } from './entities/spot.entity.js';

describe('SpotService', () => {
  let service: SpotService;
  let owned: Partial<Spot> | null;
  const spotRepository = {
    create: vi.fn((spot: Partial<Spot>) => spot),
    save: vi.fn((spot: Partial<Spot>) => Promise.resolve(spot)),
    delete: vi.fn(),
    update: vi.fn(),
    createQueryBuilder: vi.fn(() => {
      const builder = {
        where: () => builder,
        andWhere: () => builder,
        getOne: () => Promise.resolve(owned),
      };
      return builder;
    }),
  };
  const membershipRepository = { findOneBy: vi.fn() };
  const storage = {
    upload: vi.fn(() => Promise.resolve('file')),
    delete: vi.fn(),
  };
  const featureFlags = { isEnabled: vi.fn(), ensure: vi.fn() };
  const file = { buffer: Buffer.from('%PDF-1.7') } as Express.Multer.File;
  const dto = {
    number: 7,
    description: 'Near the lift',
    location: { lat: '45.7', long: '21.2' },
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    featureFlags.isEnabled.mockResolvedValue(false);
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SpotService,
        { provide: getRepositoryToken(Spot), useValue: spotRepository },
        { provide: getRepositoryToken(Schedule), useValue: {} },
        { provide: getRepositoryToken(Booking), useValue: {} },
        {
          provide: getRepositoryToken(BuildingMembership),
          useValue: membershipRepository,
        },
        {
          provide: StorageService,
          useValue: storage,
        },
        { provide: FeatureFlagService, useValue: featureFlags },
      ],
    }).compile();

    service = module.get<SpotService>(SpotService);
  });

  describe('create', () => {
    it("shares the spot with the creator's apartment", async () => {
      membershipRepository.findOneBy.mockResolvedValue({ apartment: '4' });
      const spot = await service.create('user', 'building', dto, file);
      expect(spot).toMatchObject({
        apartmentBuildingId: 'building',
        apartment: '4',
      });
    });

    it('shares it with nobody when the creator has no apartment', async () => {
      membershipRepository.findOneBy.mockResolvedValue({ apartment: '' });
      const spot = await service.create('user', 'building', dto, file);
      expect(spot).toMatchObject({
        apartmentBuildingId: null,
        apartment: null,
      });
    });
  });

  describe('create without the document flag', () => {
    it('stores the PDF and waits for review', async () => {
      const spot = await service.create('user', 'building', dto, file);
      expect(storage.upload).toHaveBeenCalled();
      expect(spot).toMatchObject({
        fileId: 'file',
        status: SpotStatus.PENDING,
      });
    });

    it('requires a document', async () => {
      await expect(service.create('user', 'building', dto)).rejects.toThrow(
        BadRequestException,
      );
      expect(spotRepository.save).not.toHaveBeenCalled();
    });

    it('stores a JPEG photo as one', async () => {
      const photo = {
        buffer: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]),
      } as Express.Multer.File;
      await service.create('user', 'building', dto, photo);
      expect(storage.upload).toHaveBeenCalledWith(
        expect.stringMatching(/\.jpg$/),
        { buffer: photo.buffer, mimetype: 'image/jpeg' },
      );
    });

    it('stores a PDF as one', async () => {
      await service.create('user', 'building', dto, file);
      expect(storage.upload).toHaveBeenCalledWith(
        expect.stringMatching(/\.pdf$/),
        { buffer: file.buffer, mimetype: 'application/pdf' },
      );
    });

    it('rejects a file that is neither a PDF nor a photo', async () => {
      const notPdf = { buffer: Buffer.from('hello') } as Express.Multer.File;
      await expect(
        service.create('user', 'building', dto, notPdf),
      ).rejects.toThrow(BadRequestException);
      expect(storage.upload).not.toHaveBeenCalled();
    });
  });

  describe('create with the document flag', () => {
    beforeEach(() => featureFlags.isEnabled.mockResolvedValue(true));

    it('confirms the spot without a document', async () => {
      const spot = await service.create('user', 'building', dto);
      expect(featureFlags.isEnabled).toHaveBeenCalledWith(
        'building',
        'SPOT_DOCUMENT_NOT_REQUIRED',
      );
      expect(storage.upload).not.toHaveBeenCalled();
      expect(spot).toMatchObject({
        fileId: null,
        status: SpotStatus.CONFIRMED,
      });
    });

    it('ignores a document that was sent anyway', async () => {
      const notPdf = { buffer: Buffer.from('hello') } as Express.Multer.File;
      const spot = await service.create('user', 'building', dto, notPdf);
      expect(storage.upload).not.toHaveBeenCalled();
      expect(spot).toMatchObject({ fileId: null });
    });
  });

  describe('update', () => {
    // The DTO's optional fields are typed as required
    const edit = { description: 'By the door' } as UpdateSpotDto;

    it('sends every edit back for review without the flag', async () => {
      owned = { id: 'spot', buildingId: 'b', status: SpotStatus.CONFIRMED };
      await service.update('user', 'spot', edit);
      expect(spotRepository.update).toHaveBeenCalledWith(
        { id: 'spot' },
        { ...edit, status: SpotStatus.PENDING, rejectionReason: null },
      );
    });

    it('keeps a confirmed spot live with the flag', async () => {
      featureFlags.isEnabled.mockResolvedValue(true);
      owned = { id: 'spot', buildingId: 'b', status: SpotStatus.CONFIRMED };
      await service.update('user', 'spot', edit);
      expect(spotRepository.update).toHaveBeenCalledWith({ id: 'spot' }, edit);
    });

    it('sends a rejected spot back for review with the flag', async () => {
      featureFlags.isEnabled.mockResolvedValue(true);
      owned = { id: 'spot', buildingId: 'b', status: SpotStatus.REJECTED };
      await service.update('user', 'spot', edit);
      expect(spotRepository.update).toHaveBeenCalledWith(
        { id: 'spot' },
        { ...edit, status: SpotStatus.PENDING, rejectionReason: null },
      );
    });
  });

  describe('underground flag', () => {
    const flagOn = (on: string) =>
      featureFlags.isEnabled.mockImplementation((_building, key: string) =>
        Promise.resolve(key === on),
      );

    it('creates the flag on startup', async () => {
      spotRepository.query = vi.fn();
      await service.onModuleInit();
      expect(featureFlags.ensure).toHaveBeenCalledWith(
        'UNDERGROUND_SPOTS',
        expect.any(String),
      );
      expect(featureFlags.ensure).toHaveBeenCalledWith(
        'UNDERGROUND_ACCESS_FOR_ALL',
        expect.any(String),
      );
    });

    it('refuses an underground spot without the flag', async () => {
      await expect(
        service.create('user', 'building', { ...dto, underground: true }, file),
      ).rejects.toThrow(BadRequestException);
      expect(featureFlags.isEnabled).toHaveBeenCalledWith(
        'building',
        'UNDERGROUND_SPOTS',
      );
      expect(storage.upload).not.toHaveBeenCalled();
      expect(spotRepository.save).not.toHaveBeenCalled();
    });

    it('creates an underground spot with the flag', async () => {
      flagOn('UNDERGROUND_SPOTS');
      const spot = await service.create(
        'user',
        'building',
        { ...dto, underground: true },
        file,
      );
      expect(spot).toMatchObject({ underground: true });
    });

    it('does not check the flag for a regular spot', async () => {
      await service.create('user', 'building', dto, file);
      expect(featureFlags.isEnabled).not.toHaveBeenCalledWith(
        'building',
        'UNDERGROUND_SPOTS',
      );
    });

    it('refuses turning a spot underground without the flag', async () => {
      owned = { id: 'spot', buildingId: 'b', underground: false };
      const edit = { underground: true } as UpdateSpotDto;
      await expect(service.update('user', 'spot', edit)).rejects.toThrow(
        BadRequestException,
      );
      expect(spotRepository.update).not.toHaveBeenCalled();
    });

    it('keeps an existing underground spot editable without the flag', async () => {
      owned = { id: 'spot', buildingId: 'b', underground: true };
      const edit = { underground: true, description: 'B2' } as UpdateSpotDto;
      await service.update('user', 'spot', edit);
      expect(spotRepository.update).toHaveBeenCalled();
    });
  });

  describe('remove', () => {
    it('lets the creator delete the spot and its PDF', async () => {
      owned = { id: 'spot', userId: 'creator', fileId: 'doc.pdf' };
      await service.remove('creator', 'spot');
      expect(spotRepository.delete).toHaveBeenCalledWith({
        id: 'spot',
        userId: 'creator',
      });
      expect(storage.delete).toHaveBeenCalledWith('doc.pdf');
    });

    it('deletes a spot that has no PDF', async () => {
      owned = { id: 'spot', userId: 'creator', fileId: null };
      await service.remove('creator', 'spot');
      expect(storage.delete).not.toHaveBeenCalled();
    });

    it('forbids a co-owner', async () => {
      owned = { id: 'spot', userId: 'creator' };
      await expect(service.remove('co-owner', 'spot')).rejects.toThrow(
        ForbiddenException,
      );
      expect(spotRepository.delete).not.toHaveBeenCalled();
      expect(storage.delete).not.toHaveBeenCalled();
    });

    it("reports someone else's spot as missing", async () => {
      owned = null;
      await expect(service.remove('stranger', 'spot')).rejects.toThrow(
        NotFoundException,
      );
    });
  });
});

describe('SpotService availability', () => {
  const clauses: string[] = [];
  let parameters: Record<string, unknown> = {};
  const joins: string[] = [];
  const builder = {
    leftJoinAndMapOne: (
      _map: string,
      _entity: unknown,
      _alias: string,
      on: string,
    ) => (joins.push(on), builder),
    where: (sql: string) => (clauses.push(sql), builder),
    andWhere: (sql: string) => (clauses.push(sql), builder),
    setParameters: (params: Record<string, unknown>) => {
      parameters = params;
      return builder;
    },
    orderBy: () => builder,
    getMany: () => Promise.resolve([]),
    getExists: () => Promise.resolve(true),
  };
  const spotRepository = { createQueryBuilder: vi.fn(() => builder) };
  const service = new SpotService(
    spotRepository as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
  const startsAt = new Date('2026-11-20T08:00:00Z');
  const endsAt = new Date('2026-11-20T10:00:00Z');

  beforeEach(() => {
    clauses.length = 0;
    joins.length = 0;
    parameters = {};
    spotRepository.createQueryBuilder.mockClear();
  });

  it('searches every building the user lives in', async () => {
    await service.findAvailable('u1', ['a', 'b'], startsAt, endsAt);
    expect(clauses).toContain('spot."buildingId" IN (:...buildingIds)');
    expect(parameters.buildingIds).toEqual(['a', 'b']);
  });

  it('names the building of each result, which may be a community one', async () => {
    await service.findAvailable('u1', ['a'], startsAt, endsAt);
    expect(joins).toEqual(['building.id::text = spot."buildingId"']);
  });

  it('opens underground spots only to garage owners of the same building', async () => {
    await service.findAvailable('u1', ['a'], startsAt, endsAt);
    expect(clauses.join('\n')).toContain(
      'own."buildingId" = spot."buildingId"',
    );
  });

  it('finds nothing for a user without a building', async () => {
    expect(await service.findAvailable('u1', [], startsAt, endsAt)).toEqual([]);
    expect(await service.isAvailable('u1', [], 'spot', startsAt, endsAt)).toBe(
      false,
    );
    expect(spotRepository.createQueryBuilder).not.toHaveBeenCalled();
  });
});

describe('ownsSpotSql', () => {
  const sql = ownsSpotSql('spot', ':userId');

  it("matches the apartment in the apartment's building, not the spot's", () => {
    expect(sql).toContain(
      'member."buildingId"::text = spot."apartmentBuildingId"',
    );
    expect(sql).toContain('member.apartment = spot.apartment');
  });

  it('shares nothing between members without an apartment', () => {
    expect(sql).toContain(`spot.apartment <> ''`);
  });
});
