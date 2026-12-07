import { Repository } from 'typeorm';
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  OnModuleInit,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Spot, SpotStatus } from './entities/spot.entity.js';
import { CreateSpotDto } from './dto/create-spot.dto.js';
import { UpdateSpotDto } from './dto/update-spot.dto.js';
import { Schedule } from './schedule/entities/schedule.entity.js';
import { randomUUID } from 'node:crypto';
import { StorageService } from '../storage/storage.service.js';
import { Booking } from '../booking/entities/booking.entity.js';
import { TIME_ZONE } from '../common/time-zone.js';
import { coverageSql } from './override/coverage.js';
import { BuildingMembership } from '../membership/entities/building-membership.entity.js';
import { Building } from '../building/entities/building.entity.js';
import { findOwnedSpot, ownsSpotSql } from './ownership.js';
import { FeatureFlagService } from '../feature-flag/feature-flag.service.js';
import {
  SPOT_DOCUMENT_NOT_REQUIRED,
  UNDERGROUND_ACCESS_FOR_ALL,
  UNDERGROUND_SPOTS,
} from './spot-flags.js';
import { detectDocumentType, DOCUMENT_TYPE_ERROR } from './document-file.js';

@Injectable()
export class SpotService implements OnModuleInit {
  constructor(
    @InjectRepository(Spot) private readonly spotRepository: Repository<Spot>,
    @InjectRepository(Schedule)
    private readonly scheduleRepository: Repository<Schedule>,
    @InjectRepository(Booking)
    private readonly bookingRepository: Repository<Booking>,
    @InjectRepository(BuildingMembership)
    private readonly membershipRepository: Repository<BuildingMembership>,
    private readonly storage: StorageService,
    private readonly featureFlags: FeatureFlagService,
  ) {}

  /** Spots created before co-ownership belong to their creator's apartment */
  async onModuleInit() {
    // Memberships keep the building as a uuid, spots as varchar
    await this.spotRepository.query(
      `UPDATE spot
       SET apartment = member.apartment, "apartmentBuildingId" = member."buildingId"::text
       FROM building_membership member
       WHERE spot.apartment IS NULL
         AND member."userId" = spot."userId"
         AND member."buildingId"::text = spot."buildingId"
         AND member.apartment <> ''`,
    );
    await this.featureFlags.ensure(
      UNDERGROUND_SPOTS,
      'Spots in this building can be marked underground',
    );
    await this.featureFlags.ensure(
      UNDERGROUND_ACCESS_FOR_ALL,
      'Every resident has a barrier remote and can book underground spots',
    );
  }

  /** Only buildings with the flag on can have underground spots */
  private async assertUndergroundAllowed(buildingId: string) {
    if (!(await this.featureFlags.isEnabled(buildingId, UNDERGROUND_SPOTS))) {
      throw new BadRequestException(
        'This building does not have underground spots',
      );
    }
  }

  async create(
    userId: string,
    buildingId: string,
    createSpotDto: CreateSpotDto,
    file?: Express.Multer.File,
  ) {
    // Checked before the upload so a refused spot leaves no file behind
    if (createSpotDto.underground)
      await this.assertUndergroundAllowed(buildingId);

    // Such buildings skip the review: the spot is live at once and admins can still reject it
    const documentNotRequired = await this.featureFlags.isEnabled(
      buildingId,
      SPOT_DOCUMENT_NOT_REQUIRED,
    );
    // A document sent where none is required is ignored
    const documentType = documentNotRequired
      ? null
      : detectDocumentType(file?.buffer);
    if (!documentNotRequired) {
      if (!file) throw new BadRequestException('A proof document is required');
      if (!documentType) throw new BadRequestException(DOCUMENT_TYPE_ERROR);
    }

    // Shared with everyone in the creator's apartment of this building
    const membership = await this.membershipRepository.findOneBy({
      userId,
      buildingId,
    });
    const apartment = membership?.apartment || null;

    // Stored as what its bytes are, whatever the client claimed. The key keeps the
    // extension, which tells the admin app how to preview it.
    const fileId =
      documentType && file
        ? await this.storage.upload(
            `${randomUUID()}.${documentType.extension}`,
            { buffer: file.buffer, mimetype: documentType.mimetype },
          )
        : null;

    try {
      return await this.spotRepository.save(
        this.spotRepository.create({
          userId,
          buildingId,
          apartmentBuildingId: apartment && buildingId,
          apartment,
          number: createSpotDto.number,
          description: createSpotDto.description,
          lat: createSpotDto.location.lat,
          long: createSpotDto.location.long,
          underground: createSpotDto.underground ?? false,
          fileId,
          status: documentNotRequired
            ? SpotStatus.CONFIRMED
            : SpotStatus.PENDING,
        }),
      );
    } catch (error) {
      if (fileId) await this.storage.delete(fileId); // don't leave a file nothing points to
      throw error;
    }
  }

  findAll() {
    return this.spotRepository.find();
  }

  /** A spot the user owns or co-owns; anyone else's is reported as missing */
  findOne(userId: string, id: string) {
    return findOwnedSpot(this.spotRepository, userId, id);
  }

  /** Spots the user created, plus those of their apartments */
  mine(userId: string) {
    return this.spotRepository
      .createQueryBuilder('spot')
      .where(ownsSpotSql('spot', ':userId'), { userId })
      .getMany();
  }

  /** The owner's view of their spot's bookings, soonest first, each with the car parked */
  async bookings(userId: string, spotId: string) {
    await this.findOne(userId, spotId);
    return this.bookingRepository.find({
      where: { spotId },
      relations: { car: true },
      order: { startsAt: 'ASC' },
    });
  }

  /** Bookable spots of the given buildings (the user's and their communities'); none without any */
  findAvailable(
    userId: string,
    buildingIds: string[],
    startsAt: Date,
    endsAt: Date,
  ) {
    if (endsAt <= startsAt) {
      throw new BadRequestException('endsAt must be after startsAt');
    }
    if (buildingIds.length === 0) return [];
    return this.availableSpots(userId, buildingIds, startsAt, endsAt)
      .orderBy('spot.number')
      .getMany();
  }

  async isAvailable(
    userId: string,
    buildingIds: string[],
    spotId: string,
    startsAt: Date,
    endsAt: Date,
  ) {
    if (buildingIds.length === 0) return false;
    return this.availableSpots(userId, buildingIds, startsAt, endsAt)
      .andWhere('spot.id = :spotId', { spotId })
      .getExists();
  }

  /**
   * Confirmed spots of the buildings that can be booked for the whole window (see
   * `coverageSql`: weekly schedule plus "Free now", minus "Busy") and that nobody has
   * booked for any part of it. Adjacent pieces merge, so a window can run past midnight
   * into the next day's schedule. Underground spots are included only if the user has
   * a barrier remote in their building: they own a confirmed underground spot there, or they
   * live there and it gives every resident a barrier remote (`UNDERGROUND_ACCESS_FOR_ALL`).
   */
  private availableSpots(
    userId: string,
    buildingIds: string[],
    startsAt: Date,
    endsAt: Date,
  ) {
    // Results can come from community buildings the user isn't in, so they carry it
    return this.spotRepository
      .createQueryBuilder('spot')
      .leftJoinAndMapOne(
        'spot.building',
        Building,
        'building',
        'building.id::text = spot."buildingId"',
      )
      .where('spot.status = :confirmed')
      .andWhere('spot."buildingId" IN (:...buildingIds)')
      .andWhere(
        `(spot.underground = false OR EXISTS (
          SELECT 1 FROM spot own
          WHERE ${ownsSpotSql('own', ':userId')}
            AND own."buildingId" = spot."buildingId"
            AND own.underground = true
            AND own.status = :confirmed
        ) OR EXISTS (
          SELECT 1 FROM building_feature_flag flag
          -- Flags and memberships keep the building as a uuid, spots as varchar
          JOIN building_membership member
            ON member."buildingId" = flag."buildingId"
          WHERE flag."buildingId"::text = spot."buildingId"
            AND flag."flagKey" = :accessForAll
            AND flag.enabled = true
            AND member."userId" = :userId
        ))`,
      )
      .andWhere(
        `${coverageSql('spot.id', ':startsAt', ':endsAt', ':timeZone')}
          @> tstzrange(CAST(:startsAt AS timestamptz), CAST(:endsAt AS timestamptz))`,
      )
      .andWhere(
        `NOT EXISTS (
          SELECT 1 FROM booking
          WHERE booking."spotId" = spot.id
            AND tstzrange(booking."startsAt", booking."endsAt")
              && tstzrange(CAST(:startsAt AS timestamptz), CAST(:endsAt AS timestamptz))
        )`,
      )
      .setParameters({
        confirmed: SpotStatus.CONFIRMED,
        accessForAll: UNDERGROUND_ACCESS_FOR_ALL,
        timeZone: TIME_ZONE,
        userId,
        buildingIds,
        startsAt,
        endsAt,
      });
  }

  async update(userId: string, id: string, updateSpotDto: UpdateSpotDto) {
    const spot = await this.findOne(userId, id);
    // Only turning a spot underground is checked: existing ones stay editable
    if (updateSpotDto.underground && !spot.underground) {
      await this.assertUndergroundAllowed(
        updateSpotDto.buildingId ?? spot.buildingId,
      );
    }
    // Without document review only a rejected spot goes back to an admin; edits keep the rest live
    const resubmit =
      spot.status === SpotStatus.REJECTED ||
      !(await this.featureFlags.isEnabled(
        spot.buildingId,
        SPOT_DOCUMENT_NOT_REQUIRED,
      ));
    await this.spotRepository.update(
      { id },
      {
        ...updateSpotDto,
        ...(resubmit && {
          status: SpotStatus.PENDING,
          // Resubmitted for review, so the old rejection no longer applies
          rejectionReason: null,
        }),
      },
    );
    return this.findOne(userId, id);
  }

  /** Co-owners can manage the spot, but only its creator can delete it */
  async remove(userId: string, id: string) {
    const spot = await this.findOne(userId, id);
    if (spot.userId !== userId) {
      throw new ForbiddenException("Only the spot's creator can delete it");
    }
    const result = await this.spotRepository.delete({ id, userId });
    // Approval already deleted a confirmed spot's document; deleting a missing key is harmless
    if (spot.fileId) await this.storage.delete(spot.fileId);
    return result;
  }
}
