import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, before, describe, it } from "node:test";
import { API, ThreadType } from "zca-js";
import { guiTheTep, taiLenZaloTungPhan } from "./tai-len-zalo-tung-phan.js";

/**
 * So từng request của bộ tải lên tự viết với request của CHÍNH zca-js, cùng một tệp: khác nhau một
 * tham số là Zalo từ chối hoặc người nhận thấy tệp hỏng, mà không test nào khác bắt được (không có
 * nick Zalo thật trong test). `API` thật, mã hóa thật; chỉ thay mạng.
 */

const KHOA = Buffer.from("khoa-gia-cho-test-32-byte-dai-ok").toString("base64");
type YeuCau = { duong: string; type: string | null; params: Record<string, unknown>; than: string; cung: number };

let thuMuc: string;
let yeuCau: YeuCau[] = [];
let dangBay = 0;
let hongPhan = 0;
let baoXong = true;

/* eslint-disable @typescript-eslint/no-explicit-any */
function taoApi(coPhan: number): any {
  const ctx: any = {
    API_TYPE: 30,
    API_VERSION: 685,
    uid: "1",
    imei: "may-1",
    userAgent: "test",
    language: "vi",
    secretKey: KHOA,
    cookie: { getCookieString: async () => "", getCookieStringSync: () => "", setCookie: async () => {} },
    uploadCallbacks: new Map(),
    options: { logging: false, polyfill: (url: string, opt: any) => traLoi(ctx, may, url, opt) },
    settings: {
      features: {
        sharefile: { max_size_share_file_v3: 1, max_file: 50, chunk_size_file: coPhan, restricted_ext_file: ["exe"] },
        socket: { ping_interval: 1000 },
      },
    },
  };
  const dichVu = new Proxy({}, { get: () => ["https://may-chu.test"] });
  const api = new (API as any)(ctx, dichVu, ["wss://may-chu.test"]);
  let may: any;
  api.custom("xemMay", (m: any) => m);
  may = api.xemMay();
  return api;
}

async function giaiMa(params: string): Promise<Record<string, unknown>> {
  const khoa = await crypto.subtle.importKey("raw", Buffer.from(KHOA, "base64"), "AES-CBC", false, ["decrypt"]);
  const chu = await crypto.subtle.decrypt({ name: "AES-CBC", iv: new Uint8Array(16) }, khoa, Buffer.from(params, "base64"));
  return JSON.parse(Buffer.from(chu).toString("utf8")) as Record<string, unknown>;
}

async function traLoi(ctx: any, may: any, url: string, opt: any): Promise<Response> {
  dangBay++;
  const u = new URL(url);
  const laTaiLen = u.pathname.endsWith("/upload");
  const params = await giaiMa(laTaiLen ? u.searchParams.get("params")! : new URLSearchParams(opt.body).get("params")!);
  const than = laTaiLen ? Buffer.from(opt.body).toString("latin1") : "";
  yeuCau.push({ duong: u.pathname, type: u.searchParams.get("type"), params, than, cung: dangBay });
  await new Promise((r) => setTimeout(r, 5));
  dangBay--;
  const chunkId = Number(params.chunkId);
  if (laTaiLen && chunkId === hongPhan) return new Response("", { status: 500 });
  const cuoi = laTaiLen && chunkId === Number(params.totalChunk);
  if (cuoi && baoXong) {
    setTimeout(() => ctx.uploadCallbacks.get("77")?.({ fileUrl: "https://may-chu.test/tep/77", fileId: "77" }), 10);
  }
  const data = laTaiLen ? { fileId: cuoi ? 77 : -1, clientFileId: params.clientId } : { msgId: 5 };
  return Response.json({ error_code: 0, data: may.utils.encodeAES(JSON.stringify({ error_code: 0, data })) });
}

const tao = (ten: string, soByte: number) => {
  const duong = path.join(thuMuc, ten);
  fs.writeFileSync(duong, Buffer.from(Array.from({ length: soByte }, (_, i) => (i * 7) % 256)));
  return duong;
};
/** Bỏ những thứ mỗi lần gửi một khác: ranh giới multipart và mã theo đồng hồ */
const chuan = (y: YeuCau) => ({
  duong: y.duong,
  type: y.type,
  params: { ...y.params, clientId: "x" } as Record<string, unknown>,
  than: y.than.replace(/-{20,}[0-9a-f]+/g, "RANH"),
});

before(() => {
  thuMuc = fs.mkdtempSync(path.join(os.tmpdir(), "tai-len-"));
});
after(() => fs.rmSync(thuMuc, { recursive: true, force: true }));
afterEach(() => {
  yeuCau = [];
  hongPhan = 0;
  baoXong = true;
});

describe("taiLenZaloTungPhan", () => {
  for (const [ten, loai] of [["phim ngắn 1.mp4", ThreadType.User], ["ghi âm.m4a", ThreadType.Group]] as const) {
    it(`gửi đúng những request zca-js gửi: ${ten}`, async () => {
      const duong = tao(ten, 2500);
      await taoApi(1000).sendMessage({ msg: "", attachments: [duong] }, "u1", loai);
      const cuaLib = yeuCau.map(chuan);
      yeuCau = [];
      const dich = { api: taoApi(1000), threadId: "u1", threadType: loai };
      await guiTheTep(dich, await taiLenZaloTungPhan(dich, duong));
      assert.equal(cuaLib.length, 4, "3 phần + 1 tin");
      const theoPhan = (a: ReturnType<typeof chuan>, b: ReturnType<typeof chuan>) =>
        Number(a.params.chunkId ?? 99) - Number(b.params.chunkId ?? 99);
      assert.deepEqual(yeuCau.map(chuan).sort(theoPhan), cuaLib.sort(theoPhan));
    });
  }

  it("mỗi lúc chỉ có vài phần đang bay", async () => {
    await taiLenZaloTungPhan({ api: taoApi(10), threadId: "u1", threadType: ThreadType.User }, tao("a.pdf", 400));
    assert.equal(yeuCau.length, 40);
    assert.ok(Math.max(...yeuCau.map((y) => y.cung)) <= 3);
  });

  it("một phần hỏng -> ném, không gửi tin nào", async () => {
    hongPhan = 2;
    await assert.rejects(taiLenZaloTungPhan({ api: taoApi(100), threadId: "u1", threadType: ThreadType.User }, tao("b.pdf", 1000)));
    assert.ok(yeuCau.every((y) => y.duong.endsWith("/upload")));
    assert.ok(yeuCau.length < 10, "không đẩy tiếp các phần sau");
  });

  it("lượt bị hủy trong lúc chờ Zalo báo xong -> ném ngay, không treo", async () => {
    baoXong = false;
    const huy = new AbortController();
    setTimeout(() => huy.abort(), 60);
    await assert.rejects(
      taiLenZaloTungPhan({ api: taoApi(1000), threadId: "u1", threadType: ThreadType.User }, tao("c.pdf", 500), huy.signal),
      /hủy/i,
    );
  });

  it("chặn trước khi gửi byte nào: quá trần của Zalo, đuôi Zalo cấm", async () => {
    const dich = { api: taoApi(1000), threadId: "u1", threadType: ThreadType.User };
    await assert.rejects(taiLenZaloTungPhan(dich, tao("d.pdf", 1024 * 1024 + 1)), /1 MB/);
    await assert.rejects(taiLenZaloTungPhan(dich, tao("e.EXE", 10)), /\.EXE/);
    assert.equal(yeuCau.length, 0);
  });
});
