import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { type API, ThreadType } from "zca-js";

/**
 * Đẩy MỘT tệp trên đĩa lên Zalo từng phần, mỗi lúc chỉ giữ vài phần trong bộ nhớ, rồi gửi thành tin.
 *
 * VÌ SAO KHÔNG DÙNG `uploadAttachment` của zca-js cho tệp lớn: nó đọc cả tệp vào bộ nhớ, dựng sẵn
 * thân của MỌI phần rồi gửi tất cả cùng lúc, sau đó đọc cả tệp lần nữa để tính checksum - đỉnh RAM
 * gấp 2-3 lần cỡ tệp, trong khi Zalo nhận tới 1 GB và container của bot có 768 MB.
 *
 * Ở đây gửi ĐÚNG những request thư viện gửi (cùng URL, cùng tham số, cùng thân) - test so từng
 * request với chính zca-js. Phần mã hóa, cookie, đọc phản hồi vẫn mượn của thư viện qua `api.custom`,
 * nên không phải vá hay chép lại lib.
 */

type MayMoc = Parameters<Parameters<API["custom"]>[1]>[0];
type PhanHoiTaiLen = { fileId?: string | number; clientFileId?: string | number };
export type TepDaLen = {
  fileId: string;
  fileUrl: string;
  clientFileId: string | number;
  checksum: string;
  soByte: number;
  tenTep: string;
};
export type DichGuiTep = { api: API; threadId: string; threadType: ThreadType };

/** Zalo báo "tệp đã xong" qua websocket; mất listener thì không bao giờ tới, và lib không đặt hạn */
const CHO_ZALO_NHAN_XONG_MS = 5 * 60_000;
/** Số phần đang bay cùng lúc. RAM đỉnh khoảng số này x 2 x cỡ một phần (vài MB) */
const SO_PHAN_CUNG_LUC = 3;
const TEN_CUA_MUON = "muonMayMocZca";

/** `api.custom` khóa cứng tên đã đăng ký, nên mỗi `api` chỉ đăng ký một lần */
function mayMocCua(api: API): MayMoc {
  const coCua = api as unknown as Record<string, (() => MayMoc) | undefined>;
  if (!coCua[TEN_CUA_MUON]) api.custom(TEN_CUA_MUON, (m) => m);
  return coCua[TEN_CUA_MUON]!();
}

const laNhom = (dich: DichGuiTep) => dich.threadType === ThreadType.Group;
/** `getFileExtension` của zca-js: đuôi không dấu chấm, giữ nguyên hoa thường */
const duoiCua = (tenTep: string) => path.extname(tenTep).slice(1);

function goc(api: API, nhom: boolean): string {
  const mayChu = (api as unknown as { zpwServiceMap: { file: string[] } }).zpwServiceMap.file[0];
  return `${mayChu}/api/${nhom ? "group" : "message"}/`;
}

function maHoa(may: MayMoc, thamSo: unknown): string {
  const chu = may.utils.encodeAES(JSON.stringify(thamSo));
  if (!chu) throw new Error("Không mã hóa được yêu cầu gửi Zalo");
  return chu;
}

function thanMotPhan(phan: Buffer, tenTep: string): { body: Buffer; headers: Record<string, string> } {
  const ranh = `--------------------------${randomBytes(12).toString("hex")}`;
  const dau = `--${ranh}\r\nContent-Disposition: form-data; name="chunkContent"; filename="${tenTep}"\r\nContent-Type: application/octet-stream\r\n\r\n`;
  return {
    body: Buffer.concat([Buffer.from(dau), phan, Buffer.from(`\r\n--${ranh}--\r\n`)]),
    headers: { "content-type": `multipart/form-data; boundary=${ranh}` },
  };
}

/** Trần của Zalo cho nick này, tính bằng byte (nhận từ máy chủ Zalo lúc đăng nhập) */
export function tranTepCuaZalo(api: API): number {
  return mayMocCua(api).ctx.settings.features.sharefile.max_size_share_file_v3 * 1024 * 1024;
}

/** Tải lên thôi, CHƯA thành tin nhắn nào. */
export async function taiLenZaloTungPhan(
  dich: DichGuiTep,
  duongDan: string,
  signal?: AbortSignal,
): Promise<TepDaLen> {
  const may = mayMocCua(dich.api);
  const { sharefile } = may.ctx.settings.features;
  const tenTep = path.basename(duongDan);
  const { size: soByte } = await fs.stat(duongDan);
  if (soByte > tranTepCuaZalo(dich.api)) {
    throw new Error(`Tệp vượt mức ${sharefile.max_size_share_file_v3} MB mà Zalo cho gửi`);
  }
  if (sharefile.restricted_ext_file.includes(duoiCua(tenTep).toLowerCase())) {
    throw new Error(`Zalo không cho gửi tệp đuôi .${duoiCua(tenTep)}`);
  }

  const coPhan = sharefile.chunk_size_file;
  const chung = {
    ...(laNhom(dich) ? { grid: dich.threadId } : { toid: dich.threadId }),
    totalChunk: Math.ceil(soByte / coPhan),
    fileName: tenTep,
    clientId: Date.now(),
    totalSize: soByte,
    imei: may.ctx.imei,
    isE2EE: 0,
    jxl: 0,
  };
  const url = `${goc(dich.api, laNhom(dich))}asyncfile/upload`;
  const bam = createHash("md5");
  let nhanXong: Promise<{ fileUrl: string; fileId: string; clientFileId: string | number }> | undefined;

  const guiPhan = async (phan: Buffer, chunkId: number) => {
    const { body, headers } = thanMotPhan(phan, tenTep);
    const params = maHoa(may, { ...chung, chunkId });
    const dichDen = may.utils.makeURL(url, { type: laNhom(dich) ? "11" : "2", params });
    const phanHoi = await may.utils.request(dichDen, { method: "POST", headers, body: body as RequestInit["body"], signal });
    const ket = (await may.utils.resolve(phanHoi)) as PhanHoiTaiLen | null;
    const fileId = String(ket?.fileId ?? "-1");
    // Chỉ phần tới SAU CÙNG mới nhận được mã tệp; đăng ký ngay, trước khi listener kịp báo xong
    if (fileId !== "-1") nhanXong = choZaloNhanXong(may, fileId, ket?.clientFileId ?? chung.clientId, signal);
  };

  const tep = await fs.open(duongDan, "r");
  const dangBay = new Set<Promise<void>>();
  // Giữ lỗi ĐẦU TIÊN ở đây chứ không trông vào `Promise.race`: phần hỏng có thể xong đúng lúc vòng
  // lặp đang đọc đĩa, khi đó nó đã rời `dangBay` và không còn ai thấy nó hỏng.
  const hong: unknown[] = [];
  try {
    for (let i = 0; i < chung.totalChunk && hong.length === 0; i++) {
      signal?.throwIfAborted();
      const phan = Buffer.alloc(Math.min(coPhan, soByte - i * coPhan));
      await tep.read(phan, 0, phan.length, i * coPhan);
      bam.update(phan);
      const viec: Promise<void> = guiPhan(phan, i + 1)
        .catch((err: unknown) => void hong.push(err))
        .finally(() => dangBay.delete(viec));
      dangBay.add(viec);
      if (dangBay.size >= SO_PHAN_CUNG_LUC) await Promise.race(dangBay);
    }
  } finally {
    await Promise.all(dangBay);
    await tep.close();
    // Hỏng giữa chừng thì không ai chờ Zalo báo xong nữa
    void nhanXong?.catch(() => {});
  }
  if (hong.length > 0) throw hong[0];
  if (!nhanXong) throw new Error("Zalo nhận đủ các phần nhưng không trả mã tệp");
  return { ...(await nhanXong), checksum: bam.digest("hex"), soByte, tenTep };
}

function choZaloNhanXong(may: MayMoc, fileId: string, clientFileId: string | number, signal?: AbortSignal) {
  return new Promise<{ fileUrl: string; fileId: string; clientFileId: string | number }>((xong, hong) => {
    const het = () => {
      clearTimeout(hen);
      signal?.removeEventListener("abort", huy);
    };
    const huy = () => {
      het();
      hong(new Error("Đã hủy gửi tệp (lượt hết thời gian)"));
    };
    const hen = setTimeout(() => {
      het();
      hong(new Error("Zalo không báo đã nhận xong tệp"));
    }, CHO_ZALO_NHAN_XONG_MS);
    signal?.addEventListener("abort", huy, { once: true });
    may.ctx.uploadCallbacks.set(fileId, (tin) => {
      het();
      xong({ fileUrl: tin.fileUrl, fileId, clientFileId });
    });
  });
}

/** Gửi tệp đã tải lên thành THẺ TỆP trong cuộc trò chuyện. */
export async function guiTheTep(dich: DichGuiTep, tep: TepDaLen): Promise<void> {
  const may = mayMocCua(dich.api);
  const params = maHoa(may, {
    fileId: tep.fileId,
    checksum: tep.checksum,
    checksumSha: "",
    extention: duoiCua(tep.tenTep),
    totalSize: tep.soByte,
    fileName: tep.tenTep,
    clientId: tep.clientFileId,
    fType: 1,
    fileCount: 0,
    fdata: "{}",
    ...(laNhom(dich) ? { grid: dich.threadId } : { toid: dich.threadId }),
    fileUrl: tep.fileUrl,
    zsource: -1,
    ttl: 0,
  });
  const url = may.utils.makeURL(`${goc(dich.api, laNhom(dich))}asyncfile/msg?`, { nretry: "0" });
  await may.utils.resolve(await may.utils.request(url, { method: "POST", body: new URLSearchParams({ params }), headers: {} }));
}
