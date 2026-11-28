import { KAPAK_SIRASI } from '../listings/kapak';
import { MAIL_TURLERI, maskeAlici } from '../mail/mail-turleri';
import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { ModerateListingDto, ModerateUserDto } from './dto/admin.dto';
import { UserRole, ReportStatus } from '@prisma/client';
import { MailService } from '../mail/mail.service';
import { SearchService } from '../search/search.service';
import { SavedSearchService } from '../saved-search/saved-search.service';
import { buildListingSlug } from '../listings/listings.service';

import { retNedeniEtiketi } from '../../common/ret-nedenleri';

@Injectable()
export class AdminService {
  constructor(
    private prisma: PrismaService,
    private mail: MailService,
    private search: SearchService,
    private savedSearch: SavedSearchService,
  ) {}

  // ── Duyuru mailleri ──────────────────────────────────────────────────────
  //
  // Duyuru pazarlama iletisidir: yalnizca MARKETING izni verenlere gider.
  // Izin kayitlarinin EN YENISI gecerlidir; kullanici izni geri cekmisse
  // eski "kabul" kaydina bakip gondermek izinsiz ileti olur.
  private async pazarlamaIzniOlanlar(adaylar: { id: string }[]): Promise<Set<string>> {
    if (adaylar.length === 0) return new Set();
    const kayitlar = await this.prisma.userConsent.findMany({
      where: { userId: { in: adaylar.map(a => a.id) }, type: 'MARKETING' },
      orderBy: { createdAt: 'desc' },
      select: { userId: true, accepted: true },
    });
    const sonDurum = new Map<string, boolean>();
    for (const k of kayitlar) {
      if (!sonDurum.has(k.userId)) sonDurum.set(k.userId, k.accepted);
    }
    return new Set([...sonDurum.entries()].filter(([, kabul]) => kabul).map(([id]) => id));
  }

  private async duyuruAlicilari(audience: string) {
    const adaylar = await this.prisma.user.findMany({
      where: { deletedAt: null, status: 'ACTIVE', emailVerifiedAt: { not: null } },
      select: { id: true, email: true, displayName: true },
    });
    if (audience === 'ALL') return adaylar;
    const izinli = await this.pazarlamaIzniOlanlar(adaylar);
    return adaylar.filter(a => izinli.has(a.id));
  }

  async duyuruListesi() {
    return this.prisma.announcement.findMany({ orderBy: { createdAt: 'desc' }, take: 50 });
  }

  async duyuruGetir(id: string) {
    const d = await this.prisma.announcement.findUnique({ where: { id } });
    if (!d) throw new NotFoundException('Duyuru bulunamadi');
    return d;
  }

  /** Gonderimden once kac kisiye gidecegini gosterir. */
  async duyuruAliciSayisi(audience: string) {
    const alicilar = await this.duyuruAlicilari(audience);
    return { aliciSayisi: alicilar.length, audience };
  }

  async duyuruOlustur(data: any, createdById?: string) {
    return this.prisma.announcement.create({ data: { ...data, createdById } });
  }

  async duyuruGuncelle(id: string, data: any) {
    const mevcut = await this.duyuruGetir(id);
    // Gonderilmis duyurunun metni degistirilemez: kayit, gercekte ne
    // gonderildigini gosteren tek belge.
    if (mevcut.status === 'SENT') {
      throw new BadRequestException('Gonderilmis duyuru duzenlenemez');
    }
    return this.prisma.announcement.update({ where: { id }, data });
  }

  async duyuruSil(id: string) {
    const mevcut = await this.duyuruGetir(id);
    if (mevcut.status === 'SENT') {
      throw new BadRequestException('Gonderilmis duyuru silinemez');
    }
    await this.prisma.announcement.delete({ where: { id } });
    return { silindi: true };
  }

  /** Yalnizca istegi yapan admine gonderir; liste etkilenmez, kayit degismez. */
  async duyuruTestGonder(id: string, email?: string, ad?: string) {
    const d = await this.duyuruGetir(id);
    if (!email) throw new BadRequestException('Test icin adres bulunamadi');
    await this.mail.sendAnnouncementEmail(email, ad || 'Motorcu', d);
    return { gonderildi: 1, test: true };
  }

  async duyuruGonder(id: string) {
    const d = await this.duyuruGetir(id);
    if (d.status === 'SENT') {
      throw new BadRequestException('Bu duyuru zaten gonderildi');
    }
    if (d.status === 'SENDING') {
      throw new BadRequestException('Bu duyuru su anda gonderiliyor');
    }

    // Once SENDING'e cekiyoruz: iki admin ayni anda basarsa ikincisi
    // yukaridaki kontrole takilir, duyuru iki kez gitmez.
    await this.prisma.announcement.update({ where: { id }, data: { status: 'SENDING' } });

    const alicilar = await this.duyuruAlicilari(d.audience);
    let gonderildi = 0;
    let hata = 0;
    for (const a of alicilar) {
      try {
        await this.mail.sendAnnouncementEmail(a.email, a.displayName || 'Motorcu', d);
        gonderildi++;
      } catch {
        hata++;
      }
      // Resend saniyede 2 istege izin veriyor; beklemeden gonderirsek
      // buyuk bolumu 429 ile duser.
      await new Promise(r => setTimeout(r, 600));
    }

    await this.prisma.announcement.update({
      where: { id },
      data: { status: 'SENT', sentAt: new Date(), sentCount: gonderildi, failCount: hata },
    });

    return { gonderildi, hata, toplam: alicilar.length };
  }


  /** Personel rolleri — buyume metriklerinden cikarilir, operasyonel sayimlarda kalir. */
  private static readonly PERSONEL_ROLLERI = ['ADMIN', 'SUPER_ADMIN', 'MODERATOR'] as const;

  /**
   * Dashboard sayaclari.
   *
   * ONEMLI AYRIM: ayni veriden iki farkli soru cikiyor ve bunlar
   * karistirilirsa her ikisi de yanlis cevaplanir.
   *
   *   OPERASYONEL  - "su an kac ilan onay bekliyor". Test kayitlari
   *                  haric ama personel hesaplari dahil; moderatorun
   *                  yapacagi is miktari bu.
   *   BUYUME       - "kac gercek kullanicimiz var". Test hesaplari VE
   *                  personel hesaplari haric.
   *
   * Onceden tek bir `totalUsers` vardi ve icinde test hesaplari da,
   * dort super admin de sayiliyordu; "kullanici sayimiz" diye okunan
   * sayi gercekte oyle degildi. Artik ikisi ayri alanda donuyor ve
   * `haricTutulan` neyin cikarildigini sayiyla soyluyor - panel bunu
   * kullaniciya yazabiliyor.
   */
  async getMetrics() {
    const [
      gercekKullanici,
      personelSayisi,
      testHesabi,
      activeListings,
      pendingListings,
      soldListings,
      testIlani,
    ] = await Promise.all([
      this.prisma.user.count({
        where: {
          deletedAt: null,
          isTestAccount: false,
          role: { notIn: [...AdminService.PERSONEL_ROLLERI] },
        },
      }),
      this.prisma.user.count({
        where: { deletedAt: null, role: { in: [...AdminService.PERSONEL_ROLLERI] } },
      }),
      this.prisma.user.count({ where: { deletedAt: null, isTestAccount: true } }),
      this.prisma.listing.count({ where: { status: 'ACTIVE', deletedAt: null, isTest: false } }),
      this.prisma.listing.count({ where: { status: 'PENDING_REVIEW', deletedAt: null, isTest: false } }),
      this.prisma.listing.count({ where: { status: 'SOLD', deletedAt: null, isTest: false } }),
      this.prisma.listing.count({ where: { deletedAt: null, isTest: true } }),
    ]);

    return {
      // Geriye donuk uyum: eski alan adi duruyor ama artik personel ve
      // test hesaplari haric. Panel yanindaki aciklamayi gosteriyor.
      totalUsers: gercekKullanici,
      activeListings,
      pendingListings,
      soldListings,
      haricTutulan: {
        personelHesabi: personelSayisi,
        testHesabi,
        testIlani,
        aciklama:
          'Kullanıcı sayısı personel (ADMIN/SUPER_ADMIN/MODERATOR) ve test hesaplarını ' +
          'içermez. İlan sayaçları test ilanlarını içermez.',
      },
    };
  }

  /**
   * Gunluk yeni ilan sayisi.
   *
   * Metrik adi raporda acikca yazilmali: panelde uzun sure yalnizca
   * "Son 7 Gun" basligiyla duruyordu ve neyin sayildigi belirsizdi
   * (uyelik mi, ilan mi, goruntuleme mi). Donen nesne artik metrigi
   * kendi icinde adlandiriyor.
   *
   * Gun siniri SUNUCUNUN yerel saatine gore degil, Europe/Istanbul'a
   * gore olmali - sunucu UTC ve gece yarisindan sonraki ilk uc saatte
   * verilen ilanlar yanlis gune dusuyordu.
   */
  async getListingsTrend(days = 7) {
    // Europe/Istanbul 2016'dan beri sabit UTC+3 (yaz saati uygulamasi yok),
    // bu yuzden ofset sabit sayi olarak guvenli. Sunucu UTC calisiyor;
    // setHours(0,0,0,0) sunucunun yerel gece yarisini verirdi ve TR
    // saatiyle 00:00-03:00 arasinda verilen ilanlar bir onceki gune
    // dusurdu.
    const TR_OFSET_MS = 3 * 3_600_000;
    const trGeceYarisi = new Date(Date.now() + TR_OFSET_MS);
    trGeceYarisi.setUTCHours(0, 0, 0, 0);
    const bugun = new Date(trGeceYarisi.getTime() - TR_OFSET_MS);

    const ranges = Array.from({ length: days }, (_, i) => {
      const start = new Date(bugun.getTime() - (days - 1 - i) * 86_400_000);
      const end = new Date(start.getTime() + 86_400_000);
      return { start, end };
    });

    const counts = await Promise.all(
      ranges.map(({ start, end }) =>
        this.prisma.listing.count({
          where: { createdAt: { gte: start, lt: end }, deletedAt: null, isTest: false },
        }),
      ),
    );

    return {
      metrik: 'Günlük yeni ilan',
      birim: 'ilan',
      zamanDilimi: 'Europe/Istanbul',
      not: 'Oluşturulma tarihine göre sayılır; test ilanları hariç tutulmuştur. Onay durumuna bakılmaz.',
      baslangic: ranges[0]?.start.toISOString() ?? null,
      bitis: ranges[ranges.length - 1]?.end.toISOString() ?? null,
      gunler: ranges.map(({ start }, i) => ({
        day: start.toLocaleDateString('tr-TR', { weekday: 'short', timeZone: 'Europe/Istanbul' }),
        // Gun etiketi de Europe/Istanbul takvim gunu olmali.
        // toISOString() UTC gunu veriyor: TR gece yarisi UTC'de hala
        // onceki gun oldugu icin her etiket bir gun geriye kayiyordu
        // (bugun 17'siyken son sutun "2026-10-16" yaziyordu).
        date: new Intl.DateTimeFormat('en-CA', {
          timeZone: 'Europe/Istanbul', year: 'numeric', month: '2-digit', day: '2-digit',
        }).format(start),
        ilanlar: counts[i],
      })),
    };
  }

  async getNotificationSummary() {
    const [pendingListings, openReports] = await Promise.all([
      this.prisma.listing.count({ where: { status: 'PENDING_REVIEW', deletedAt: null, isTest: false } }),
      this.prisma.report.count({ where: { status: 'OPEN' } }),
    ]);

    return {
      pendingListings,
      openReports,
      total: pendingListings + openReports,
    };
  }

  /**
   * Moderasyon kuyrugu.
   *
   * `search` parametresi sonradan eklendi: panel bu ucu "Onay Bekleyen"
   * sekmesinde cagiriyor ve aramayi gonderiyordu ama uc onu YOK SAYIYORDU.
   * Yani o sekmede arama kutusuna yazmak hicbir sey yapmiyor, kullanici da
   * "bu ilan kuyrukta yok" sonucuna variyordu. Filtre mantigi
   * getAllListings ile ayni olmali, iki yerde ayrismasin.
   */
  async getPendingListings(page = 1, limit = 20, search?: string, testDahil = false) {
    const skip = (page - 1) * limit;
    const where = this.listingWhere('PENDING_REVIEW', search, testDahil);
    const [items, total] = await Promise.all([
      this.prisma.listing.findMany({
        where,
        orderBy: { createdAt: 'asc' },
        skip,
        take: limit,
        include: {
          images: { take: 1, orderBy: { sortOrder: 'asc' } },
          seller: { select: { id: true, displayName: true, email: true } },
          category: { select: { id: true, name: true } },
        },
      }),
      this.prisma.listing.count({ where }),
    ]);

    return { items, meta: { total, page, limit, totalPages: Math.ceil(total / limit) } };
  }

  async moderateListing(id: string, adminId: string, dto: ModerateListingDto) {
    const listing = await this.prisma.listing.findFirst({
      where: { id, deletedAt: null },
      include: { seller: { select: { id: true, email: true, displayName: true } } },
    });
    if (!listing) throw new NotFoundException('Listing not found');

    const [updated] = await this.prisma.$transaction([
      this.prisma.listing.update({
        where: { id },
        data: {
          status: dto.action,
          publishedAt: dto.action === 'ACTIVE' ? new Date() : listing.publishedAt,
          // Ret nedeni yalnizca reddederken yaziliyor; sonradan onaylanirsa
          // temizleniyor, yoksa yayindaki ilan eski ret koduyla dolasirdi.
          rejectionReason:
            dto.action === 'REJECTED' ? (dto.rejectionReason ?? null) : null,
        },
      }),
      this.prisma.auditLog.create({
        data: {
          actorId: adminId,
          action: dto.action === 'ACTIVE' ? 'listing.approve' : 'listing.reject',
          entity: 'Listing',
          entityId: id,
          meta: { note: dto.note, rejectionReason: dto.rejectionReason ?? null },
        },
      }),
    ]);

    // Test ilani onaylanabiliyor (moderasyon kurallari aynen isliyor) ama
    // normal kullaniciya giden yan etkileri tetiklemiyor: takipci
    // bildirimi, kayitli arama uyarisi ve arama indeksi. Isaret hicbir
    // yetki ya da moderasyon kontrolunu devre disi birakmiyor, yalnizca
    // dagitimi durduruyor.
    const testIlani = listing.isTest;

    if (dto.action === 'ACTIVE') {
      const full = await this.prisma.listing.findFirst({
        where: { id },
        include: {
          images: { orderBy: KAPAK_SIRASI, take: 1 },
          category: { include: { parent: { select: { slug: true } } } },
          brand: true,
          seller: { select: { id: true, displayName: true, email: true } },
        },
      });
      const listingSlug = full ? buildListingSlug(full) : id;
      this.mail.sendListingApprovedEmail((full?.seller as any)?.email ?? (listing.seller as any).email, (full?.seller as any)?.displayName ?? (listing.seller as any).displayName, listing.title, listingSlug).catch(() => null);
      this.prisma.notification.create({
        data: {
          userId: listing.seller.id,
          type: 'listing.approved',
          title: 'İlanın yayında! 🎉',
          body: `"${listing.title}" ilanın onaylandı ve yayına alındı.`,
          payload: { listingId: id, listingSlug },
        },
      }).catch(() => null);

      // Satıcıyı takip edenlere haber ver.
      //
      // Takip özelliği vardı ama hiçbir bildirim üretmiyordu - kullanıcı
      // takip ediyor, karşılığında hiçbir şey olmuyordu, yani özellik
      // fiilen ölüydü. Haber ilan ONAYLANDIĞINDA gidiyor, verildiğinde
      // değil: henüz moderasyondan geçmemiş bir ilanı duyurmak, reddedilen
      // içeriği takipçilere göstermek demek olurdu.
      if (!testIlani) {
        this.takipcilereYeniIlanBildir(listing.seller.id, id, listing.title, listingSlug).catch(() => null);
      }

      if (full && !testIlani) {
        this.search.indexListing({
          id: full.id,
          title: full.title,
          description: full.description,
          price: Number(full.price),
          originalPrice: full.originalPrice ? Number(full.originalPrice) : undefined,
          condition: full.condition,
          city: full.city ?? undefined,
          sizeLabel: full.sizeLabel ?? undefined,
          categoryId: full.categoryId,
          categoryName: (full.category as any)?.name ?? '',
          brandId: full.brandId ?? undefined,
          brandName: (full.brand as any)?.name ?? undefined,
          sellerId: full.sellerId,
          sellerName: (full.seller as any)?.displayName ?? '',
          imageUrl: (full.images as any)?.[0]?.url ?? undefined,
          slug: listingSlug,
          status: 'ACTIVE',
          createdAt: new Date(full.createdAt).getTime(),
        }).catch(() => null);

        this.savedSearch.notifyMatching({
          id: full.id,
          title: full.title,
          price: Number(full.price),
          categoryId: full.categoryId,
          brandId: full.brandId,
          city: full.city,
          condition: full.condition,
          category: full.category as any,
        }).catch(() => null);
      }
    } else if (dto.action === 'REJECTED') {
      const retSebebi =
        [retNedeniEtiketi(dto.rejectionReason), dto.note?.trim()].filter(Boolean).join(' — ') ||
        undefined;
      this.mail.sendListingRejectedEmail(listing.seller.email, listing.seller.displayName, listing.title, retSebebi).catch(() => null);
      this.search.removeListing(id).catch(() => null);
      this.prisma.notification.create({
        data: {
          userId: listing.seller.id,
          type: 'listing.rejected',
          title: 'İlanın onaylanmadı',
          // Saticiya once kodun insan okunur etiketi, varsa serbest metin
          // aciklamasi gidiyor. Kod her zaman var olacagi icin "sebep
          // yazilmamis" ret bildirimleri de artik bos degil.
          body: (() => {
            const etiket = retNedeniEtiketi(dto.rejectionReason);
            const sebep = [etiket, dto.note?.trim()].filter(Boolean).join(' — ');
            return sebep
              ? `"${listing.title}" ilanın reddedildi. Sebep: ${sebep}`
              : `"${listing.title}" ilanın reddedildi. Düzenleyip tekrar gönderebilirsin.`;
          })(),
          payload: { listingId: id },
        },
      }).catch(() => null);
    } else if (dto.action === 'ARCHIVED') {
      this.search.removeListing(id).catch(() => null);
    }

    return updated;
  }

  async deleteListing(id: string, adminId: string) {
    const listing = await this.prisma.listing.findFirst({ where: { id, deletedAt: null } });
    if (!listing) throw new NotFoundException('Listing not found');

    await this.prisma.$transaction([
      this.prisma.listing.update({ where: { id }, data: { deletedAt: new Date(), status: 'ARCHIVED' } }),
      this.prisma.auditLog.create({
        data: { actorId: adminId, action: 'listing.delete', entity: 'Listing', entityId: id, meta: {} },
      }),
    ]);

    this.search.removeListing(id).catch(() => null);
    return { success: true };
  }

  /**
   * Ilan listesi filtresi — pending kuyrugu ve genel liste icin ortak.
   *
   * `testDahil` varsayilan olarak KAPALI: test ilanlari normal moderasyon
   * listesine karismamali. Ayri gormek isteyen `/test-kayitlari` ekranini
   * ya da bu bayragi kullaniyor. Bayragi acma yetkisi ucta kisitli.
   */
  private listingWhere(status?: string, search?: string, testDahil = false) {
    const where: any = { deletedAt: null };
    if (status && status !== 'ALL') where.status = status;
    if (!testDahil) where.isTest = false;
    if (search) {
      const q = search.trim();
      const cuid = q.match(/c[a-z0-9]{24}/)?.[0];
      where.OR = [
        { title: { contains: q, mode: 'insensitive' } },
        { seller: { displayName: { contains: q, mode: 'insensitive' } } },
        ...(cuid ? [{ id: cuid }] : []),
      ];
    }
    return where;
  }

  async getAllListings(page = 1, limit = 20, status?: string, search?: string, testDahil = false) {
    const skip = (page - 1) * limit;
    const where = this.listingWhere(status, search, testDahil);

    const [items, total] = await Promise.all([
      this.prisma.listing.findMany({
        where, skip, take: limit,
        orderBy: { createdAt: 'desc' },
        include: {
          images: { orderBy: KAPAK_SIRASI, take: 1 },
          seller: { select: { id: true, displayName: true, email: true } },
          category: { select: { id: true, name: true } },
        },
      }),
      this.prisma.listing.count({ where }),
    ]);

    return { items, meta: { total, page, limit, totalPages: Math.ceil(total / limit) } };
  }

  // Prisma'nin dondurdugu ham User kaydi passwordHash ve tcKimlik gibi alanlar
  // iceriyor; bunlar hicbir API yanitinda yer almamali (tarayici hafizasina,
  // gelistirici konsoluna, ara sunucu kayitlarina dusuyor). Panelin ihtiyaci
  // olan alanlar bunlar.
  private readonly guvenliKullaniciAlanlari = {
    id: true, email: true, displayName: true, role: true, status: true,
    createdAt: true, updatedAt: true,
  } as const;

  /**
   * Yetki kaybi korumalari.
   *
   * Bu kontroller YOKTU ve yoklugu iki somut kilitlenme senaryosu
   * uretiyordu:
   *
   * 1. SON SUPER ADMIN. Tek super admin kalmissa rolunu dusurmek
   *    (ya da hesabini askiya almak) panele BIR DAHA super admin
   *    yetkisiyle girilemez hale getiriyordu. Rol degistirme ucunun
   *    kendisi SUPER_ADMIN'e kisitli oldugu icin geri donusu de yok.
   *
   * 2. MODERATOR -> PERSONEL HESABINI ASKIYA ALMA. `moderateUser`
   *    uzerinde @Roles yok, yani controller seviyesindeki MODERATOR
   *    yetkisi geciyordu. Bir moderator super admin hesabini
   *    askiya alabiliyordu.
   *
   * Kontroller yalnizca ENGELLIYOR; hicbir hesabin rolunu ya da
   * durumunu kendiliginden degistirmiyor.
   */
  private async aktifSuperAdminSayisi(): Promise<number> {
    return this.prisma.user.count({
      where: { role: 'SUPER_ADMIN', deletedAt: null, status: 'ACTIVE' },
    });
  }

  async changeUserRole(id: string, adminId: string, role: UserRole) {
    const user = await this.prisma.user.findUnique({ where: { id } });
    if (!user) throw new NotFoundException('User not found');

    if (id === adminId && role !== user.role) {
      throw new BadRequestException(
        'Kendi rolünüzü değiştiremezsiniz. Başka bir süper yöneticiden isteyin.',
      );
    }
    if (user.role === 'SUPER_ADMIN' && role !== 'SUPER_ADMIN') {
      if ((await this.aktifSuperAdminSayisi()) <= 1) {
        throw new BadRequestException(
          'Son aktif süper yöneticinin rolü düşürülemez; panele erişim tamamen kaybedilir. ' +
          'Önce başka bir hesabı SUPER_ADMIN yapın.',
        );
      }
    }

    const [updated] = await this.prisma.$transaction([
      this.prisma.user.update({ where: { id }, data: { role }, select: this.guvenliKullaniciAlanlari }),
      this.prisma.auditLog.create({
        data: {
          actorId: adminId,
          action: 'user.role_change',
          entity: 'User',
          entityId: id,
          meta: { oldRole: user.role, newRole: role },
        },
      }),
    ]);

    // Yeni admin/moderatör ise hoş geldiniz maili gönder
    const adminRoles = ['ADMIN', 'SUPER_ADMIN', 'MODERATOR'];
    if (adminRoles.includes(role) && !adminRoles.includes(user.role)) {
      const adminUrl = process.env.ADMIN_URL ?? 'https://admin.motorya.com.tr';
      this.mail.sendAdminWelcomeEmail(user.email, user.displayName, role, adminUrl).catch(() => null);
    }

    return updated;
  }

  async moderateUser(id: string, adminId: string, dto: ModerateUserDto, actorRole?: string) {
    const user = await this.prisma.user.findUnique({ where: { id } });
    if (!user) throw new NotFoundException('User not found');

    if (id === adminId && dto.status !== 'ACTIVE') {
      throw new BadRequestException('Kendi hesabınızı askıya alamazsınız.');
    }
    const personel = (AdminService.PERSONEL_ROLLERI as readonly string[]).includes(user.role);
    if (personel && dto.status !== 'ACTIVE' && actorRole !== 'SUPER_ADMIN') {
      throw new BadRequestException(
        'Personel hesaplarının durumunu yalnızca süper yönetici değiştirebilir.',
      );
    }
    if (user.role === 'SUPER_ADMIN' && dto.status !== 'ACTIVE') {
      if ((await this.aktifSuperAdminSayisi()) <= 1) {
        throw new BadRequestException(
          'Son aktif süper yönetici askıya alınamaz; panele erişim tamamen kaybedilir.',
        );
      }
    }

    const [updated] = await this.prisma.$transaction([
      this.prisma.user.update({ where: { id }, data: { status: dto.status }, select: this.guvenliKullaniciAlanlari }),
      this.prisma.auditLog.create({
        data: {
          actorId: adminId,
          action: `user.${dto.status.toLowerCase()}`,
          entity: 'User',
          entityId: id,
          meta: { note: dto.note },
        },
      }),
    ]);

    return updated;
  }

  async getAuditLog(
    page = 1,
    limit = 50,
    filters: { scope?: 'admin' | 'all'; entity?: string; action?: string; from?: string; to?: string } = {},
  ) {
    const skip = (page - 1) * limit;
    const where: any = {};

    if (filters.scope === 'admin') {
      where.actor = { role: { in: ['ADMIN', 'SUPER_ADMIN', 'MODERATOR'] } };
    }
    if (filters.entity) where.entity = filters.entity;
    if (filters.action) where.action = filters.action;
    if (filters.from || filters.to) {
      where.createdAt = {
        ...(filters.from ? { gte: new Date(filters.from) } : {}),
        ...(filters.to ? { lte: new Date(filters.to) } : {}),
      };
    }

    const [items, total] = await Promise.all([
      this.prisma.auditLog.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
        include: {
          actor: { select: { id: true, displayName: true, email: true, role: true } },
        },
      }),
      this.prisma.auditLog.count({ where }),
    ]);

    return { items, meta: { total, page, limit, totalPages: Math.ceil(total / limit) } };
  }

  // Gercek ad-soyad yalnizca ADMIN ve SUPER_ADMIN'e doner. Moderatorun isi
  // ilan ve sikayet moderasyonu; uyelerin yasal adini gormesi gerekmiyor ve
  // bu ekran panele erisimi olan herkesin onunde duruyor.

  /**
   * Bir satıcının ilanı yayına girince onu takip edenlere bildirim + mail.
   *
   * Takipçi sayısı büyüyebileceği için mail tek tek değil toplu sorguyla
   * hazırlanıyor; bildirim tercihinde "follows" kapalı olanlar eleniyor.
   */
  private async takipcilereYeniIlanBildir(
    sellerId: string,
    listingId: string,
    listingTitle: string,
    listingSlug: string,
  ) {
    const [satici, takipler] = await Promise.all([
      this.prisma.user.findUnique({ where: { id: sellerId }, select: { displayName: true } }),
      this.prisma.userFollow.findMany({ where: { followingId: sellerId }, select: { followerId: true } }),
    ]);
    if (!satici || takipler.length === 0) return;

    const takipciIds = takipler.map(t => t.followerId);

    await this.prisma.notification.createMany({
      data: takipciIds.map(uid => ({
        userId: uid,
        type: 'follow.new_listing',
        title: `🔔 ${satici.displayName} yeni ilan verdi`,
        body: `"${listingTitle}" yayında.`,
        payload: { listingId, listingSlug, sellerId },
      })),
    });

    const takipciler = await this.prisma.user.findMany({
      where: { id: { in: takipciIds }, deletedAt: null, status: 'ACTIVE', emailVerifiedAt: { not: null } },
      select: { email: true, displayName: true, notificationPrefs: true },
    });
    for (const t of takipciler) {
      const prefs = (t.notificationPrefs as any) ?? {};
      if (prefs.follows === false) continue;
      this.mail
        .sendFollowedSellerListingEmail(t.email, t.displayName, satici.displayName, listingTitle, listingSlug)
        .catch(() => null);
    }
  }

  async getUsers(page = 1, limit = 20, search?: string, rol?: string) {
    const gercekAdiGorebilir = rol === 'ADMIN' || rol === 'SUPER_ADMIN';
    const where: any = { deletedAt: null };
    if (search) {
      where.OR = [
        { email: { contains: search, mode: 'insensitive' } },
        { displayName: { contains: search, mode: 'insensitive' } },
        ...(gercekAdiGorebilir
          ? [{ realName: { contains: search, mode: 'insensitive' } }]
          : []),
      ];
    }

    const skip = (page - 1) * limit;
    // Durum dağılımı: moderasyonda "kaç aktif / askıda / banlı" bilgisi
    // sayfalamadan bağımsız lazım. Aynı `where` ile hesaplanıyor, yani
    // arama yapıldığında eşleşen kayıtların dağılımını gösteriyor.
    const statusGroupsPromise = this.prisma.user.groupBy({
      by: ['status'],
      where,
      _count: { _all: true },
    });

    const [items, total] = await Promise.all([
      this.prisma.user.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
        select: {
          id: true,
          email: true,
          displayName: true,
          // Gercek ad artik herkese acik degil; panelde gorunur kalmali
          // (kimlik dogrulama, fatura, sikayet incelemesi) - ama yalnizca
          // ADMIN/SUPER_ADMIN icin.
          realName: gercekAdiGorebilir,
          role: true,
          status: true,
          ratingAvg: true,
          ratingCount: true,
          salesCount: true,
          createdAt: true,
          lastLoginAt: true,
        },
      }),
      this.prisma.user.count({ where }),
    ]);

    // Sosyal istatistikler: ayrı sorgular (tablolar henüz Prisma client'ta olmayabilir, graceful fallback)
    const enriched = await Promise.all(items.map(async u => {
      try {
        const [followerCount, blockedByCount, listingCount, favoriteCount] = await Promise.all([
          (this.prisma as any).userFollow?.count({ where: { followingId: u.id } }) ?? 0,
          (this.prisma as any).userBlock?.count({ where: { blockedId: u.id } }) ?? 0,
          this.prisma.listing.count({ where: { sellerId: u.id, deletedAt: null } }),
          this.prisma.favorite.count({ where: { userId: u.id } }),
        ]);
        return { ...u, followerCount, blockedByCount, listingCount, favoriteCount };
      } catch {
        return { ...u, followerCount: 0, blockedByCount: 0, listingCount: 0, favoriteCount: 0 };
      }
    }));

    // Son giriş zamanı iki kaynaktan: önce User.lastLoginAt, yoksa denetim
    // kaydı.
    //
    // Denetim kaydı tek başına yetmiyordu: AuditLog her gün budanıyor ve 30
    // günden eski kayıtlar siliniyor. Dolayısıyla 30 gündür girmemiş bir
    // kullanıcı panelde "hiç giriş yok" olarak görünüyordu - ölçümde 20
    // kullanıcının 15'i bu durumdaydı. Şüpheli bir hesabı incelerken en
    // yanıltıcı sonuç buydu: "hiç girmemiş" ile "uzun süredir girmemiş"
    // birbirinden ayırt edilemiyordu.
    //
    // Kalıcı kolon artık her girişte damgalanıyor. Denetim kaydı yedek
    // olarak duruyor: kolon eklenmeden önce giriş yapmış kullanıcılar için
    // hâlâ 30 günlük pencere içinde bilgi verebiliyor.
    const loginRows = items.length
      ? await this.prisma.auditLog.groupBy({
          by: ['actorId'],
          where: { actorId: { in: items.map((u) => u.id) }, action: 'auth.login_success' },
          _max: { createdAt: true },
        })
      : [];
    const lastLoginByUser = new Map(loginRows.map((r) => [r.actorId, r._max.createdAt]));

    // SON ETKINLIK, son girisin AYNISI DEGIL.
    //
    // lastLoginAt yalnizca kullanici parola (ya da Google / panel MFA)
    // girdiginde yaziliyor. Oturumlar uzun yasiyor ve token yenilemesi
    // damgayi guncellemiyor, dolayisiyla her gun siteye giren biri
    // haftalarca "girmemis" gorunebiliyordu. Olculdu: canlida bir
    // kullanicinin damgasi 26 Eylul'de kalmisken cihazi 8 Ekim'de aktifti -
    // 12 gunluk kullanim gorunmuyordu. Uyuyan hesap taramasinda en yaniltici
    // durum buydu.
    //
    // Device.lastSeenAt her token yenilemesinde zaten guncelleniyor, yani
    // dogru veri elimizde vardi; panel onu kullanmiyordu. Yeni kolon ya da
    // migration gerekmiyor.
    //
    // Iptal edilmis cihazlar haric: cikis yapilmis bir oturumun son
    // kullanimi "kullanici hala aktif" anlamina gelmiyor.
    const etkinlikRows = items.length
      ? await this.prisma.device.groupBy({
          by: ['userId'],
          where: { userId: { in: items.map((u) => u.id) }, revokedAt: null },
          _max: { lastSeenAt: true },
        })
      : [];
    const sonEtkinlik = new Map(etkinlikRows.map((r) => [r.userId, r._max.lastSeenAt]));

    const statusGroups = await statusGroupsPromise;
    const byStatus = { ACTIVE: 0, PENDING: 0, SUSPENDED: 0, BANNED: 0 };
    for (const g of statusGroups) {
      byStatus[g.status as keyof typeof byStatus] = g._count._all;
    }

    return {
      items: enriched.map((u) => ({
        ...u,
        lastLoginAt: u.lastLoginAt ?? lastLoginByUser.get(u.id) ?? null,
        sonEtkinlik: sonEtkinlik.get(u.id) ?? null,
      })),
      meta: { total, page, limit, totalPages: Math.ceil(total / limit), byStatus },
    };
  }

  // Reports
  /**
   * Konuşmaları listeler — anlaşmazlık incelemesinde doğru konuşmayı bulmak için.
   * Mesaj İÇERİĞİ burada dönmez; içerik yalnızca MessagesService.getMessagesForAdmin
   * üzerinden, gerekçe ile ve denetim kaydı düşerek okunabilir.
   */
  async getConversations(page = 1, limit = 20, opts: { userId?: string; listingId?: string; q?: string } = {}) {
    const skip = (page - 1) * limit;
    const where: any = {};
    if (opts.listingId) where.listingId = opts.listingId;
    if (opts.userId) where.participants = { some: { userId: opts.userId } };
    if (opts.q) {
      // Katılımcı adı/e-postası ya da ilan başlığı ile ara
      where.OR = [
        { participants: { some: { user: { displayName: { contains: opts.q, mode: 'insensitive' } } } } },
        { participants: { some: { user: { email: { contains: opts.q, mode: 'insensitive' } } } } },
        { listing: { title: { contains: opts.q, mode: 'insensitive' } } },
      ];
    }

    const [items, total] = await Promise.all([
      this.prisma.conversation.findMany({
        where,
        orderBy: { updatedAt: 'desc' },
        skip,
        take: limit,
        include: {
          listing: { select: { id: true, title: true, status: true } },
          participants: {
            include: { user: { select: { id: true, displayName: true, email: true, status: true } } },
          },
          _count: { select: { messages: true } },
        },
      }),
      this.prisma.conversation.count({ where }),
    ]);

    // Son mesaj zamanı (içerik değil) — listede sıralama/bağlam için
    const lastMessages = items.length
      ? await this.prisma.message.groupBy({
          by: ['conversationId'],
          where: { conversationId: { in: items.map((c) => c.id) }, deletedAt: null },
          _max: { createdAt: true },
        })
      : [];
    const lastByConv = new Map(lastMessages.map((m) => [m.conversationId, m._max.createdAt]));

    return {
      items: items.map((c) => ({
        id: c.id,
        listing: c.listing,
        participants: c.participants.map((p) => p.user),
        messageCount: c._count.messages,
        lastMessageAt: lastByConv.get(c.id) ?? null,
        createdAt: c.createdAt,
        updatedAt: c.updatedAt,
      })),
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  async getReports(page = 1, limit = 20, status?: string) {
    const skip = (page - 1) * limit;
    const where: any = {};
    if (status) where.status = status;

    const [items, total] = await Promise.all([
      this.prisma.report.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
        include: {
          reporter: { select: { id: true, displayName: true, email: true } },
          listing: {
            select: {
              id: true, title: true, status: true,
              images: { take: 1, orderBy: { sortOrder: 'asc' } },
              seller: { select: { id: true, displayName: true } },
            },
          },
          // Şikayet bir yazışmadan doğduysa: moderatör tek tıkla mesajlara
          // geçebilsin diye konuşma kimliği ve mesaj sayısı. İçerik dönmez.
          conversation: { select: { id: true, _count: { select: { messages: true } } } },
        },
      }),
      this.prisma.report.count({ where }),
    ]);

    // Kullanici sikayetlerinde (targetType USER) ilan yok; panel sikayet
    // edilen kisiyi gosterebilsin diye adi ekleniyor. Report.targetUserId
    // bir iliski degil, bu yuzden ayri sorgu.
    const hedefIdler = [...new Set(items.map((r) => r.targetUserId).filter((x): x is string => !!x))];
    const hedefler = hedefIdler.length
      ? await this.prisma.user.findMany({ where: { id: { in: hedefIdler } }, select: { id: true, displayName: true } })
      : [];
    const hedefAdi = new Map(hedefler.map((u) => [u.id, u]));
    const zengin = items.map((r) => ({ ...r, targetUser: r.targetUserId ? hedefAdi.get(r.targetUserId) ?? null : null }));

    return { items: zengin, meta: { total, page, limit, totalPages: Math.ceil(total / limit) } };
  }

  async updateReportStatus(id: string, adminId: string, status: ReportStatus, note?: string) {
    const report = await this.prisma.report.findUnique({ where: { id } });
    if (!report) throw new NotFoundException('Report not found');

    const updated = await this.prisma.report.update({
      where: { id },
      data: { status, reviewedAt: new Date() },
    });

    await this.prisma.auditLog.create({
      data: {
        actorId: adminId,
        action: `report.${status.toLowerCase()}`,
        entity: 'Report',
        entityId: id,
        meta: { note },
      },
    });

    // Şikâyetçiye sonucu bildir.
    //
    // App Store 1.2 yalnızca şikâyet mekanizması istemiyor, şikâyet edene
    // SONUCUN bildirilmesini de istiyor. Şikâyet moderatöre ulaşıyordu ama
    // şikâyetçi bir daha hiçbir şey duymuyordu - taahhüdün yarısı eksikti.
    //
    // OPEN'a geri alınması bir sonuç değil, o yüzden yalnızca kapanış
    // durumlarında mail çıkıyor.
    if (status !== 'OPEN') {
      this.sikayetcileBildir(report.reporterId, report.listingId, status).catch(() => null);
    }

    return updated;
  }

  /**
   * Şikâyet sonucunu şikâyetçiye ilet.
   *
   * ACTIONED = kurallara aykırı bulundu ve işlem yapıldı.
   * REVIEWED / DISMISSED = incelendi, aykırılık bulunmadı.
   */
  private async sikayetcileBildir(
    reporterId: string,
    listingId: string | null,
    status: ReportStatus,
  ) {
    const [sikayetci, ilan] = await Promise.all([
      this.prisma.user.findFirst({
        where: { id: reporterId, deletedAt: null, status: 'ACTIVE', emailVerifiedAt: { not: null } },
        select: { email: true, displayName: true },
      }),
      listingId
        ? this.prisma.listing.findUnique({ where: { id: listingId }, select: { title: true } })
        : Promise.resolve(null),
    ]);
    if (!sikayetci) return;

    const baslik = ilan?.title ?? 'bildirdiğin içerik';
    const islemYapildi = status === 'ACTIONED';

    await this.prisma.notification.create({
      data: {
        userId: reporterId,
        type: 'report.resolved',
        title: islemYapildi ? 'Şikâyetin sonuçlandı' : 'Şikâyetin incelendi',
        body: islemYapildi
          ? `"${baslik}" için gerekli işlem yapıldı.`
          : `"${baslik}" incelendi, kurallara aykırı bir durum bulunmadı.`,
        payload: { listingId },
      },
    });

    // Bildirim tercihine bakmıyoruz: bu bir pazarlama ya da etkileşim maili
    // değil, kullanıcının kendi başlattığı bir işlemin sonucu.
    this.mail
      .sendReportResolvedEmail(sikayetci.email, sikayetci.displayName, baslik, islemYapildi)
      .catch(() => null);
  }
  /**
   * Gönderilen maillerin üstveri listesi (admin paneli).
   *
   * Alıcı DB'de ham duruyor ama panele MASKELİ dönüyor; "ne attık"
   * sorusu tür ve konuyla cevaplanıyor, tam adres gerekmiyor. Filtre
   * için alıcıya göre arama ham alan üzerinde yapılıyor, maske dönüşten
   * önce uygulanıyor.
   */
  async emailLoglari(params: { tur?: string; durum?: string; q?: string; page?: number; limit?: number }) {
    const page = Math.max(1, params.page ?? 1);
    const limit = Math.min(params.limit ?? 30, 100);
    const where: any = {};
    if (params.tur) where.tur = params.tur;
    if (params.durum) where.durum = params.durum;
    if (params.q) where.alici = { contains: params.q, mode: 'insensitive' };

    const [kayitlar, toplam] = await this.prisma.$transaction([
      this.prisma.emailLog.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.emailLog.count({ where }),
    ]);

    return {
      items: kayitlar.map((k) => ({
        id: k.id,
        alici: maskeAlici(k.alici),
        tur: k.tur,
        etiket: k.etiket,
        konu: k.konu,
        durum: k.durum,
        hata: k.hata,
        createdAt: k.createdAt,
      })),
      meta: { total: toplam, page, limit, totalPages: Math.ceil(toplam / limit) },
      // Filtre açılır menüsü için bilinen türler (etiketleriyle).
      turler: Object.values(MAIL_TURLERI)
        .map((t) => ({ tur: t.tur, etiket: t.etiket }))
        .filter((t, i, a) => a.findIndex((x) => x.tur === t.tur) === i)
        .sort((a, b) => a.etiket.localeCompare(b.etiket, 'tr')),
    };
  }

  /** Son 30 günün tür bazında gönderim özeti (ekranın üst şeridi). */
  async emailOzet() {
    const otuzGun = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const satirlar = await this.prisma.emailLog.groupBy({
      by: ['tur', 'durum'],
      where: { createdAt: { gte: otuzGun } },
      _count: { _all: true },
    });
    const etiketler = new Map(Object.values(MAIL_TURLERI).map((t) => [t.tur, t.etiket]));
    const birlesik: Record<string, { tur: string; etiket: string; kabul: number; hata: number; atlandi: number }> = {};
    for (const r of satirlar) {
      const g = (birlesik[r.tur] ??= { tur: r.tur, etiket: etiketler.get(r.tur) ?? r.tur, kabul: 0, hata: 0, atlandi: 0 });
      (g as any)[r.durum] = r._count._all;
    }
    return {
      gun: 30,
      turler: Object.values(birlesik).sort((a, b) => (b.kabul + b.hata) - (a.kabul + a.hata)),
    };
  }
}
