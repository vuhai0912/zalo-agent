import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { ThreadType, ZaloApiError } from "zca-js";
import { cleanupTestEnv, setupTestEnv } from "../../shared/test-env-setup.js";

let dataDir: string;
let mod: typeof import("./gui-tep-tu-url.js");
let database: typeof import("../../conversation/database.js");

before(async () => {
  dataDir = setupTestEnv({ SEND_FILE_LARGE_PER_HOUR: "2", SEND_DELAY_MIN_MS: "0", SEND_DELAY_MAX_MS: "0" });
  mod = await import("./gui-tep-tu-url.js");
  database = await import("../../conversation/database.js");
});
after(() => {
  database.closeDatabase();
  cleanupTestEnv(dataDir);
});

const MB = 1024 * 1024;
/** Thứ tự MỌI việc chạm Zalo, để kiểm cả thứ tự lẫn "không gửi gì" */
let viec: string[] = [];
let hongTaiLen = false;
let tuChoiDinhDang = false;
let anhBia: string | null = "https://zalo.test/bia.jpg";
let tepCuoi = "";

/* eslint-disable @typescript-eslint/no-explicit-any */
const api = {
  sendMessage: async (t: { msg?: string; attachments?: string[]; styles?: unknown[] }) => {
    if (tuChoiDinhDang && t.styles?.length) throw new ZaloApiError("tham số không hợp lệ", 112);
    viec.push(t.attachments ? `lib:${path.basename(t.attachments[0]!)}:${t.msg ?? ""}` : `chu:${t.msg}`);
    return {};
  },
  sendVideo: async (v: { width: number; height: number; duration: number; thumbnailUrl: string }) => {
    viec.push(`video:${v.width}x${v.height}:${v.duration}:${v.thumbnailUrl}`);
    return {};
  },
} as any;

/** Tệp giả có cỡ thật trên đĩa (thưa, không tốn chỗ), đầu tệp là `dau` */
const phuThuoc = (tenTep: string, soByte: number, dau: Buffer = Buffer.from("%PDF-1.7 khong phai anh dau nhe")) =>
  ({
    taiXuong: async (_url: string, o: { thuMuc: string; truocKhiTai?: (n: number) => void }) => {
      o.truocKhiTai?.(soByte);
      const duongDan = path.join(o.thuMuc, tenTep);
      fs.writeFileSync(duongDan, dau);
      fs.truncateSync(duongDan, soByte);
      tepCuoi = duongDan;
      return { duongDan, tenTep, soByte };
    },
    taiLen: async (_d: unknown, duongDan: string) => {
      viec.push(`len:${path.basename(duongDan)}`);
      if (hongTaiLen) throw new Error("Zalo từ chối");
      return { fileId: "1", fileUrl: "https://zalo.test/v", clientFileId: 1, checksum: "x", soByte, tenTep };
    },
    guiThe: async () => void viec.push("the"),
    anhBia: async () => anhBia,
  }) as any;

const gui = (p: unknown, them: Record<string, string> = {}, khoa = "acc:t1") =>
  mod.guiTepTuUrl({ api, threadId: "t1", threadType: ThreadType.User }, khoa, { url: "https://x.test/a", ...them }, undefined, p as any);

const hop = (ten: string, ...than: Buffer[]) => {
  const t = Buffer.concat(than);
  const dau = Buffer.alloc(8);
  dau.writeUInt32BE(8 + t.length);
  dau.write(ten, 4, "latin1");
  return Buffer.concat([dau, t]);
};
function mp4(rong: number, cao: number, giay: number): Buffer {
  const mvhd = Buffer.alloc(100);
  mvhd.writeUInt32BE(1000, 12);
  mvhd.writeUInt32BE(giay * 1000, 16);
  const tkhd = Buffer.alloc(84);
  tkhd.writeInt32BE(0x10000, 40);
  tkhd.writeInt32BE(0x10000, 56);
  tkhd.writeUInt32BE(rong * 65536, 76);
  tkhd.writeUInt32BE(cao * 65536, 80);
  return Buffer.concat([hop("ftyp", Buffer.from("isomiso2")), hop("moov", hop("mvhd", mvhd), hop("trak", hop("tkhd", tkhd))), hop("mdat", Buffer.alloc(16))]);
}

beforeEach(() => {
  viec = [];
  hongTaiLen = false;
  tuChoiDinhDang = false;
  anhBia = "https://zalo.test/bia.jpg";
  mod.resetHanMucTepLon();
});

describe("guiTepTuUrl", () => {
  it("tệp nhỏ đi đường cũ của zca-js, xong là xóa tệp tạm", async () => {
    assert.deepEqual(await gui(phuThuoc("bao gia.pdf", 1000), { caption: "Báo giá" }), { tenTep: "bao gia.pdf", soByte: 1000, dang: "tep" });
    assert.deepEqual(viec, ["lib:bao gia.pdf:Báo giá"]);
    assert.equal(fs.existsSync(path.dirname(tepCuoi)), false);
  });

  it("tệp trên 25 MB đẩy từng phần, chữ đi trước thẻ tệp", async () => {
    await gui(phuThuoc("ghi am.m4a", 26 * MB), { caption: "Đoạn bạn cần" });
    assert.deepEqual(viec, ["len:ghi am.m4a", "chu:Đoạn bạn cần", "the"]);
  });

  it("Zalo từ chối định dạng của chữ thì gửi chữ trơn, không để mất tệp vừa đẩy lên", async () => {
    tuChoiDinhDang = true;
    await gui(phuThuoc("a.zip", 26 * MB), { caption: "**Báo giá** tháng 8" });
    assert.deepEqual(viec, ["len:a.zip", "chu:Báo giá tháng 8", "the"]);
  });

  it("mp4 có ảnh bìa hiện thành khung video, khung hình đọc từ chính tệp", async () => {
    const ra = await gui(phuThuoc("a.mp4", 30 * MB, mp4(854, 480, 95)), { thumbnail: "https://x.test/b.jpg" });
    assert.equal(ra.dang, "video");
    assert.deepEqual(viec, ["len:a.mp4", "video:854x480:95000:https://zalo.test/bia.jpg"]);
    assert.equal((await gui(phuThuoc("nang.mp4", 300 * MB, mp4(854, 480, 9)), { thumbnail: "https://x.test/b.jpg" })).dang, "video");
  });

  it("không chắc khung hình hay không có ảnh bìa -> thẻ tệp, không đoán", async () => {
    await gui(phuThuoc("a.mp4", 2000, Buffer.from("khong phai mp4")), { thumbnail: "https://x.test/b.jpg" });
    anhBia = null;
    await gui(phuThuoc("b.mp4", 2000, mp4(854, 480, 9)), { thumbnail: "https://x.test/b.jpg" });
    assert.deepEqual(viec, ["lib:a.mp4:", "lib:b.mp4:"]);
  });

  it("hết suất tệp lớn thì dừng TRƯỚC khi tải; tệp nhỏ và cuộc trò chuyện khác vẫn gửi được", async () => {
    for (let i = 0; i < 2; i++) await gui(phuThuoc("a.zip", 26 * MB));
    tepCuoi = "";
    await assert.rejects(gui(phuThuoc("a.zip", 26 * MB)), /Đã gửi 2 tệp lớn/);
    assert.equal(tepCuoi, "", "không được tải byte nào");
    await assert.rejects(gui({ ...phuThuoc("a.zip", 26 * MB), taiXuong: async (_u: string, o: any) => o.truocKhiTai(0) }), /Đã gửi 2 tệp lớn/, "nguồn không khai cỡ");
    await gui(phuThuoc("b.pdf", 10));
    await gui(phuThuoc("a.zip", 26 * MB), {}, "acc:t2");
  });

  it("gửi hỏng thì trả lại suất và không gửi chữ mồ côi", async () => {
    hongTaiLen = true;
    for (let i = 0; i < 4; i++) await assert.rejects(gui(phuThuoc("a.zip", 26 * MB), { caption: "x" }), /Zalo từ chối/);
    assert.ok(viec.every((v) => v.startsWith("len:")));
    assert.equal(fs.existsSync(path.dirname(tepCuoi)), false);
  });
});
