import fs from "node:fs/promises";
import path from "node:path";
import { getTuning } from "../../config/runtime-tuning-settings.js";
import { enqueueSend } from "../../middleware/rate-limiter.js";
import { createHourlyRateLimit } from "../../shared/hourly-rate-limit.js";
import { createLogger } from "../../shared/logger.js";
import { taiTepCongKhaiXuongDia } from "../../shared/tai-tep-cong-khai-xuong-dia.js";
import { withTempDir } from "../../shared/temp-file-store.js";
import { chuanBiAnhBiaVideo } from "../../video/chuan-bi-anh-bia-video.js";
import { docThongTinMp4 } from "../../video/doc-khung-hinh-mp4.js";
import { xepHangTaiVideo } from "../../video/hang-doi-tai-video.js";
import { type DichGuiTep, guiTheTep, taiLenZaloTungPhan } from "../../zalo/tai-len-zalo-tung-phan.js";
import { tinKemFile } from "./clean-tool-caption.js";
import { doiDuoiTheoByteThat } from "./doi-duoi-file-theo-byte-that.js";
import { guiFileKemCaption, guiTinCoDuongLui } from "./send-attachment-with-caption.js";

/**
 * Tải tệp từ link công khai rồi gửi vào cuộc trò chuyện.
 *
 * Tệp nhỏ đi đường cũ của zca-js. Tệp LỚN đi qua đĩa và lên Zalo từng phần (`tai-len-zalo-tung-phan.ts`):
 * con số 25 MB trước đây là mức bot tự đặt vì cả tệp nằm trong RAM, không phải giới hạn của Zalo.
 */

const log = createLogger("gui-tep-tu-url");

const MB = 1024 * 1024;
/** Từ mức này trở lên thì đẩy từng phần, và tính vào hạn mức mỗi giờ */
const TEP_LON_BYTE = 25 * MB;
/** Hạn chót cho cả lần tải về: nguồn nhỏ giọt không được giữ đĩa và lượt chat mãi */
const HAN_TAI_VE_MS = 10 * 60_000;
/** Đủ cho phần mục lục của một mp4 dài hàng giờ khi nó nằm đầu tệp */
const DAU_TEP_BYTE = 8 * MB;

const hanMucTepLon = createHourlyRateLimit({
  limit: () => getTuning("SEND_FILE_LARGE_PER_HOUR"),
  buildReason: ({ used, limit, waitMinutes }) =>
    `Đã gửi ${used} tệp lớn trong 1 giờ qua (trần ${limit}). Thử lại sau khoảng ${waitMinutes} phút, hoặc đưa người dùng đường dẫn để tự tải.`,
});
/** Chỉ dùng cho test */
export const resetHanMucTepLon = hanMucTepLon.reset;

export type YeuCauGuiTep = { url: string; caption?: string | undefined; thumbnail?: string | undefined };
export type KetQuaGuiTep = { tenTep: string; soByte: number; dang: "tep" | "video" };
/** Chỗ chạm ra ngoài, thay được CHỈ để test */
export type PhuThuocGuiTep = {
  taiXuong: typeof taiTepCongKhaiXuongDia;
  taiLen: typeof taiLenZaloTungPhan;
  guiThe: typeof guiTheTep;
  anhBia: typeof chuanBiAnhBiaVideo;
};
const PHU_THUOC_THAT: PhuThuocGuiTep = {
  taiXuong: taiTepCongKhaiXuongDia,
  taiLen: taiLenZaloTungPhan,
  guiThe: guiTheTep,
  anhBia: chuanBiAnhBiaVideo,
};

async function docDauTep(duongDan: string, toiDa: number): Promise<Buffer> {
  const tep = await fs.open(duongDan, "r");
  try {
    const { size } = await tep.stat();
    const dau = Buffer.alloc(Math.min(size, toiDa));
    await tep.read(dau, 0, dau.length, 0);
    return dau;
  } finally {
    await tep.close();
  }
}

export async function guiTepTuUrl(
  dich: DichGuiTep,
  threadKey: string,
  { url, caption, thumbnail }: YeuCauGuiTep,
  signal?: AbortSignal,
  phuThuoc: PhuThuocGuiTep = PHU_THUOC_THAT,
): Promise<KetQuaGuiTep> {
  const conSuat = (soByteKhai: number) => {
    // Không khai cỡ (0) thì coi như lớn: nếu không, hết suất vẫn tải trọn tệp về rồi mới từ chối
    const chacNho = soByteKhai > 0 && soByteKhai <= TEP_LON_BYTE;
    if (chacNho || hanMucTepLon.conSuat(threadKey)) return;
    // `check` chỉ để lấy câu báo: hết suất thì nó không ghi nhận gì
    const het = hanMucTepLon.check(threadKey);
    if (!het.ok) throw new Error(het.reason);
  };

  return withTempDir(async (thuMuc) => {
    const tai = await phuThuoc.taiXuong(url, {
      maxBytes: getTuning("SEND_FILE_MAX_MB") * MB,
      thuMuc,
      truocKhiTai: conSuat,
      hanTongMs: HAN_TAI_VE_MS,
      ...(signal && { signal }),
    });
    // Tên có thể nói dối (CDN trả AVIF cho link .jpg) - zca-js chọn nhánh gửi theo ĐUÔI
    const tenTep = doiDuoiTheoByteThat(tai.tenTep, await docDauTep(tai.duongDan, 64));
    const duongDan = path.join(thuMuc, tenTep);
    if (duongDan !== tai.duongDan) await fs.rename(tai.duongDan, duongDan);
    const { soByte } = tai;

    const laMp4 = path.extname(tenTep).toLowerCase() === ".mp4";
    if (laMp4 && thumbnail) {
      const daGui = await guiKhungVideo(dich, threadKey, { duongDan, soByte, caption, thumbnail }, signal, phuThuoc);
      if (daGui) return { tenTep, soByte, dang: "video" };
    }
    if (soByte <= TEP_LON_BYTE) {
      await guiFileKemCaption(dich.api, threadKey, dich.threadId, dich.threadType, duongDan, caption);
      return { tenTep, soByte, dang: "tep" };
    }
    await guiTepLon(dich, threadKey, duongDan, caption, signal, phuThuoc);
    log.info({ soByte }, "đã gửi tệp lớn");
    return { tenTep, soByte, dang: "tep" };
  });
}

/** Tệp lớn tính suất TRƯỚC khi đẩy lên, và trả lại nếu không gửi được. */
async function tinhSuat<T>(threadKey: string, soByte: number, viec: () => Promise<T>): Promise<T> {
  if (soByte <= TEP_LON_BYTE) return viec();
  const suat = hanMucTepLon.check(threadKey);
  if (!suat.ok) throw new Error(suat.reason);
  try {
    // Chung hàng đợi với tải video: hai việc nặng băng thông không chạy chồng nhau
    return await xepHangTaiVideo(viec, getTuning("VIDEO_MAX_CONCURRENT"));
  } catch (err) {
    hanMucTepLon.hoanSuat(threadKey);
    throw err;
  }
}

/** Chữ đi trước tệp, như `sendMessage` của zca-js vẫn làm với tệp không phải ảnh */
async function guiChu(dich: DichGuiTep, caption: string | undefined): Promise<void> {
  const tin = tinKemFile(caption);
  if (tin.msg) await guiTinCoDuongLui(dich.api, dich.threadId, dich.threadType, tin);
}

async function guiTepLon(
  dich: DichGuiTep,
  threadKey: string,
  duongDan: string,
  caption: string | undefined,
  signal: AbortSignal | undefined,
  phuThuoc: PhuThuocGuiTep,
): Promise<void> {
  const { size } = await fs.stat(duongDan);
  await tinhSuat(threadKey, size, async () => {
    // Đẩy lên NGOÀI hàng đợi gửi của thread: tệp nặng mất cả phút, tin khác không phải chờ
    const tep = await phuThuoc.taiLen(dich, duongDan, signal);
    await enqueueSend(threadKey, async () => {
      await guiChu(dich, caption);
      await phuThuoc.guiThe(dich, tep);
    });
  });
}

/** `false` = chưa gửi gì, dùng thẻ tệp: thiếu ảnh bìa hoặc không đọc được khung hình từ tệp. */
async function guiKhungVideo(
  dich: DichGuiTep,
  threadKey: string,
  { duongDan, soByte, caption, thumbnail }: { duongDan: string; soByte: number; caption: string | undefined; thumbnail: string },
  signal: AbortSignal | undefined,
  phuThuoc: PhuThuocGuiTep,
): Promise<boolean> {
  // Khai sai khung hình làm ứng dụng Zalo trên điện thoại sập, nên không đọc được thì không đoán
  const { khung, thoiLuongMs } = docThongTinMp4(await docDauTep(duongDan, DAU_TEP_BYTE));
  if (!khung) return false;
  const anhBia = await phuThuoc.anhBia(dich, thumbnail);
  if (!anhBia) return false;
  await tinhSuat(threadKey, soByte, async () => {
    const tep = await phuThuoc.taiLen(dich, duongDan, signal);
    await enqueueSend(threadKey, async () => {
      await guiChu(dich, caption);
      await dich.api.sendVideo(
        { videoUrl: tep.fileUrl, thumbnailUrl: anhBia, duration: thoiLuongMs ?? 0, width: khung.width, height: khung.height },
        dich.threadId,
        dich.threadType,
      );
    });
  });
  return true;
}
