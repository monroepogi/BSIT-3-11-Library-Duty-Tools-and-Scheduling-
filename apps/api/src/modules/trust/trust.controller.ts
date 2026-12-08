import { randomUUID } from 'node:crypto';
import { Body, Controller, Get, Inject, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { signOicDutyCert, signStudentPassCert } from '@vits/shared-crypto';
import type {
  DutyCertificateDto,
  StudentPassCertificateDto,
  TrustPublicKeyDto,
  UserProfileDto,
} from '@vits/shared-types';
import { IsString, MinLength } from 'class-validator';
import { CurrentUser, JwtAuthGuard, Roles, RolesGuard } from '../../common/auth.guards';
import { InMemoryApiStore } from '../../repositories/in-memory.store';

export class IssueStudentPassDto {
  @IsString()
  @MinLength(2)
  deviceId!: string;

  @IsString()
  @MinLength(20)
  studentDevicePubkey!: string;
}

export class IssueOicDutyCertDto {
  @IsString()
  shiftId!: string;

  @IsString()
  sectionId!: string;

  @IsString()
  @MinLength(2)
  deviceId!: string;

  @IsString()
  @MinLength(20)
  oicDevicePubkey!: string;
}

@ApiTags('trust')
@Controller()
export class TrustController {
  constructor(@Inject(InMemoryApiStore) private readonly store: InMemoryApiStore) {}

  @Get('trust/keys')
  getTrustKeys(): { keys: TrustPublicKeyDto[] } {
    return { keys: this.store.trustKeys };
  }

  @Post('student/pass-certificates')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('student')
  @ApiBearerAuth()
  issueStudentPass(
    @CurrentUser() user: UserProfileDto,
    @Body() dto: IssueStudentPassDto,
  ): StudentPassCertificateDto {
    const now = Date.now();
    return signStudentPassCert(
      {
        id: `scert-${randomUUID()}`,
        studentId: user.id,
        studentName: user.fullName,
        universityId: user.universityId,
        studentDevicePubkey: dto.studentDevicePubkey,
        validFrom: new Date(now - 60_000).toISOString(),
        validTo: new Date(now + 24 * 3600_000).toISOString(),
        kid: this.store.config.trustKid,
      },
      this.store.config.trustPrivateKeyB64,
    );
  }

  @Post('oic/duty-certificates')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('oic')
  @ApiBearerAuth()
  issueOicDutyCert(
    @CurrentUser() user: UserProfileDto,
    @Body() dto: IssueOicDutyCertDto,
  ): DutyCertificateDto {
    const sectionId = dto.sectionId || this.store.sections[0]?.id || 'sec-periodicals';
    const now = Date.now();
    const cert = signOicDutyCert(
      {
        id: `ocert-${randomUUID()}`,
        oicId: user.id,
        oicName: user.fullName,
        sectionId,
        sectionName: 'PLV CEIT Library',
        shiftId: dto.shiftId,
        oicDevicePubkey: dto.oicDevicePubkey,
        validFrom: new Date(now - 60_000).toISOString(),
        validTo: new Date(now + 12 * 3600_000).toISOString(),
        kid: this.store.config.trustKid,
      },
      this.store.config.trustPrivateKeyB64,
    );
    this.store.dutyCertificates.unshift(cert);
    return cert;
  }
}
