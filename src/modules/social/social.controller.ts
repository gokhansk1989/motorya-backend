import { Controller, Post, Delete, Get, Param, UseGuards, Request, Body, HttpCode, HttpStatus } from '@nestjs/common';
import { IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import { AuthGuard } from '@nestjs/passport';
import { SocialService } from './social.service';
import { OptionalJwtGuard } from '../../common/guards/optional-jwt.guard';

class KullaniciSikayetDto {
  @IsString() @MinLength(2) @MaxLength(120) reason!: string;
  @IsOptional() @IsString() @MaxLength(1000) description?: string;
  @IsOptional() @IsString() @MaxLength(40) conversationId?: string;
}

@Controller('users')
export class SocialController {
  constructor(private social: SocialService) {}

  @Post(':id/follow')
  @UseGuards(AuthGuard('jwt'))
  follow(@Request() req: any, @Param('id') id: string) {
    return this.social.toggleFollow(req.user.id, id);
  }

  @Post(':id/block')
  @UseGuards(AuthGuard('jwt'))
  block(@Request() req: any, @Param('id') id: string) {
    return this.social.toggleBlock(req.user.id, id);
  }

  // Kullanici (ozellikle mesajlasmada) sikayeti. App Store 1.2: kullanici
  // icerigi olan her yerde - mesajlar dahil - sikayet edebilmek gerekiyor;
  // onceden yalnizca ilan sikayeti vardi.
  @Post(':id/report')
  @UseGuards(AuthGuard('jwt'))
  @HttpCode(HttpStatus.OK)
  report(@Request() req: any, @Param('id') id: string, @Body() dto: KullaniciSikayetDto) {
    return this.social.reportUser(req.user.id, id, dto.reason, dto.description, dto.conversationId);
  }

  @Get(':id/relation')
  @UseGuards(OptionalJwtGuard)
  relation(@Request() req: any, @Param('id') id: string) {
    if (!req.user) return { isFollowing: false, isBlocked: false, isFollowedBy: false, isBlockedBy: false };
    return this.social.getRelationStatus(req.user.id, id);
  }

  @Get('me/following')
  @UseGuards(AuthGuard('jwt'))
  following(@Request() req: any) {
    return this.social.getFollowing(req.user.id);
  }

  @Get('me/blocked')
  @UseGuards(AuthGuard('jwt'))
  blocked(@Request() req: any) {
    return this.social.getBlocked(req.user.id);
  }
}
