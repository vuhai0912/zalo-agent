import fs from "node:fs";
import path from "node:path";
import { Transform, type TransformCallback } from "node:stream";
import { pipeline } from "node:stream/promises";
import zlib from "node:zlib";
import { LoiTaiVe } from "./safe-download-host-allowlist.js";
import { type DownloadOptions, fileNameFromUrl, formatMb, moPhanHoiCongKhai } from "./safe-remote-download.js";

/**
 * Tải tệp từ URL công khai THẲNG XUỐNG ĐĨA, không giữ nội dung trong bộ nhớ.
 *
 * Vì sao có bên cạnh `downloadFromPublicUrl`: hàm đó trả Buffer nên trần phải đặt theo RAM của
 * container. Zalo nhận tệp tới 1 GB, nên thứ quyết định trần khi gửi tệp phải là đĩa, không phải RAM.
 * Cùng một lớp gác (IP nội bộ, từng hop chuyển hướng) vì mở URL bằng chung `moPhanHoiCongKhai`.
 */

/** Chừa cho DB, log và phần còn lại của máy chủ: bot không được là thứ làm đầy ổ đĩa */
const DIA_PHAI_CHUA_BYTE = 1024 * 1024 * 1024;
/**
 * Chỗ các lượt tải ĐANG CHẠY sẽ còn ghi tới. Nhiều tệp bắt đầu cùng lúc thì tệp nào cũng thấy đĩa còn
 * trống, nên phải trừ phần đã hứa cho nhau. Nguồn không khai cỡ thì tính bằng trần.
 */
let dangGiuCho = 0;

/** Tên tệp trên Linux tối đa 255 BYTE, một chữ có dấu chiếm tới 3 byte */
const TEN_TOI_DA_BYTE = 200;

/** Đếm byte SAU giải nén: tệp nén 1 MB bung ra hàng GB cũng phải dừng ở trần */
class CatKhiVuotTran extends Transform {
  daGhi = 0;
  constructor(private readonly tran: number) {
    super();
  }
  override _transform(manh: Buffer, _bang: BufferEncoding, xong: TransformCallback): void {
    this.daGhi += manh.length;
    if (this.daGhi > this.tran) xong(new LoiTaiVe("qua-lon", `Nội dung vượt giới hạn ${formatMb(this.tran)}`));
    else xong(null, manh);
  }
}

function boGiaiNen(kieu: string | undefined): Transform | null {
  switch ((kieu ?? "").trim().toLowerCase()) {
    case "":
    case "identity":
      return null;
    case "gzip":
    case "x-gzip":
      return zlib.createGunzip();
    case "br":
      return zlib.createBrotliDecompress();
    default:
      throw new Error("Trang nguồn nén tệp bằng kiểu chưa đọc được");
  }
}

/** Node đọc header theo latin1, mà nhiều máy chủ gửi thẳng chữ UTF-8: "Báo cáo" thành "BÃ¡o cÃ¡o" */
function docHeaderUtf8(chu: string): string {
  const utf8 = Buffer.from(chu, "latin1").toString("utf8");
  return utf8.includes("\uFFFD") ? chu : utf8;
}

/**
 * Tên tệp người nhận sẽ thấy: `Content-Disposition` nếu máy chủ có khai, không thì lấy từ URL.
 *
 * Chữ này do máy chủ ngoài đặt và sẽ thành tên tệp trên đĩa: bỏ đường dẫn, ký tự điều khiển, ký tự ẩn
 * và ngoặc vuông (nhãn trong lịch sử chat), giữ dấu tiếng Việt.
 */
export function tenTepTuPhanHoi(contentDisposition: string | undefined, url: URL): string {
  const macDinh = fileNameFromUrl(url);
  const maHoa = /filename\*\s*=\s*utf-8''([^;]+)/i.exec(contentDisposition ?? "")?.[1];
  const thuong = /filename\s*=\s*(?:"([^"]*)"|([^;]+))/i.exec(contentDisposition ?? "");
  let ten = docHeaderUtf8(thuong?.[1] ?? thuong?.[2] ?? "");
  try {
    if (maHoa) ten = decodeURIComponent(maHoa.trim());
  } catch {
    // Mã hóa hỏng: dùng tên thường nếu có
  }
  const sach = ten
    .normalize("NFC")
    .replace(/[\\/]/g, "-")
    .replace(/[\p{C}[\]<>:"|?*]/gu, "")
    .replace(/\s+/g, " ")
    .replace(/^[.\s-]+|[.\s]+$/g, "");
  if (!sach) return macDinh;
  const duoi = path.extname(sach).slice(0, 12);
  // Cắt thô trước: tên dài hàng nghìn ký tự mà bớt từng chữ một thì đứng cả bot
  let than = [...path.basename(sach, path.extname(sach))].slice(0, TEN_TOI_DA_BYTE);
  while (Buffer.byteLength(than.join("")) > TEN_TOI_DA_BYTE) than = than.slice(0, -1);
  return than.join("") + duoi;
}

export type TepTrenDia = { duongDan: string; tenTep: string; soByte: number };

/**
 * Ghi vào `thuMuc` (đã có sẵn). Hỏng thì ném và KHÔNG để lại tệp dở.
 *
 * `mo` thay được CHỈ để test: lớp gác chặn máy chủ test ở 127.0.0.1, đúng việc của nó.
 */
export async function taiTepCongKhaiXuongDia(
  rawUrl: string,
  options: DownloadOptions & {
    thuMuc: string;
    /** Gọi TRƯỚC khi tải thân, với cỡ máy chủ khai (0 = không khai); ném là dừng */
    truocKhiTai?: (soByteKhai: number) => void;
  },
  mo: typeof moPhanHoiCongKhai = moPhanHoiCongKhai,
): Promise<TepTrenDia> {
  const { res, url, signal } = await mo(rawUrl, options, { "Accept-Encoding": "identity" });
  let giuCho = 0;
  try {
    const khai = Number(res.headers["content-length"]) || 0;
    options.truocKhiTai?.(khai);
    const { bavail, bsize } = await fs.promises.statfs(options.thuMuc);
    const canCho = khai || options.maxBytes;
    if (bavail * bsize - dangGiuCho - canCho < DIA_PHAI_CHUA_BYTE) {
      throw new Error("Máy chủ của bot sắp đầy ổ đĩa, chưa nhận được tệp này");
    }
    giuCho = canCho;
    dangGiuCho += giuCho;

    const tenTep = tenTepTuPhanHoi(res.headers["content-disposition"], url);
    const duongDan = path.join(options.thuMuc, tenTep);
    const dem = new CatKhiVuotTran(options.maxBytes);
    const giaiNen = boGiaiNen(res.headers["content-encoding"]);
    const ghi = fs.createWriteStream(duongDan, { mode: 0o600, flags: "wx" });
    try {
      await pipeline(giaiNen ? [res, giaiNen, dem, ghi] : [res, dem, ghi], { signal });
      if (dem.daGhi === 0) throw new LoiTaiVe("rong", "Nội dung rỗng");
    } catch (err) {
      await fs.promises.rm(duongDan, { force: true });
      throw err;
    }
    return { duongDan, tenTep, soByte: dem.daGhi };
  } finally {
    dangGiuCho -= giuCho;
    res.destroy();
  }
}
