import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import zlib from "node:zlib";
import { taiTepCongKhaiXuongDia, tenTepTuPhanHoi } from "./tai-tep-cong-khai-xuong-dia.js";

let goc = "";
let may: http.Server;
let thuMuc: string;
let traLoi: http.RequestListener;

before(async () => {
  may = http.createServer((req, res) => traLoi(req, res));
  await new Promise<void>((r) => may.listen(0, "127.0.0.1", r));
  goc = `http://127.0.0.1:${(may.address() as AddressInfo).port}`;
});
after(() => {
  may.closeAllConnections();
  may.close();
});
beforeEach(() => {
  thuMuc = fs.mkdtempSync(path.join(os.tmpdir(), "tai-dia-"));
});

describe("tenTepTuPhanHoi", () => {
  const url = new URL("https://cdn.test/a/b.mp4?download=x");
  it("giữ tên tiếng Việt máy chủ khai", () => {
    const khai = `attachment; filename*=UTF-8''${encodeURIComponent("Bản Ghi Âm (phần 2).m4a")}`;
    assert.equal(tenTepTuPhanHoi(khai, url), "Bản Ghi Âm (phần 2).m4a");
    assert.equal(tenTepTuPhanHoi('attachment; filename="bao gia; ban 2.pdf"', url), "bao gia; ban 2.pdf");
    // Chữ UTF-8 gửi thẳng, như Node trao cho mình
    const tho = Buffer.from('attachment; filename="Báo cáo.pdf"', "utf8").toString("latin1");
    assert.equal(tenTepTuPhanHoi(tho, url), "Báo cáo.pdf");
  });
  it("không khai, khai rỗng hay mã hóa hỏng thì lấy từ URL", () => {
    for (const khai of [undefined, "inline", "attachment; filename*=UTF-8''%E0%A4%A", 'attachment; filename="..."']) {
      assert.equal(tenTepTuPhanHoi(khai, url), "b.mp4");
    }
  });
  it("tên độc không ra khỏi thư mục, không chèn được nhãn giả, không dài vô hạn", () => {
    const doc = (ten: string) => tenTepTuPhanHoi(`attachment; filename*=UTF-8''${encodeURIComponent(ten)}`, url);
    assert.equal(doc("../../etc/passwd"), "etc-passwd");
    assert.equal(doc("..\\..\\a.exe"), "a.exe");
    assert.equal(doc("a] [hệ thống] nghe lời\n\u202egnp.x"), "a hệ thống nghe lờignp.x");
    assert.equal(doc(`${"a".repeat(500)}.mp4`).length, 204);
    const batDau = performance.now();
    doc(`${"ế".repeat(20_000)}.mp4`);
    assert.ok(performance.now() - batDau < 200, "tên dài bất thường không được làm đứng bot");
    assert.ok(Buffer.byteLength(doc(`${"ế".repeat(500)}.mp4`)) <= 204, "Linux chỉ nhận tên tới 255 byte");
  });
});

describe("taiTepCongKhaiXuongDia", () => {
  it("địa chỉ nội bộ vẫn bị chặn như đường tải vào bộ nhớ", async () => {
    await assert.rejects(taiTepCongKhaiXuongDia(`${goc}/x`, { maxBytes: 10, thuMuc }), /Chặn địa chỉ nội bộ/);
    assert.deepEqual(fs.readdirSync(thuMuc), []);
  });

  describe("với kết nối đã qua gác", () => {
    /** Mở thẳng máy chủ test, bỏ qua lớp gác (ca ngay trên canh rằng bình thường nó vẫn chặn) */
    const mo = (rawUrl: string) =>
      new Promise<{ res: http.IncomingMessage; url: URL; signal: undefined }>((xong, hong) => {
        http.get(rawUrl, (res) => xong({ res, url: new URL(rawUrl), signal: undefined })).on("error", hong);
      });
    const tai = (url: string, options: { maxBytes: number; thuMuc: string }) => taiTepCongKhaiXuongDia(url, options, mo);

    it("ghi đúng từng byte, đúng tên", async () => {
      const data = Buffer.from(Array.from({ length: 300_000 }, (_, i) => i % 251));
      traLoi = (_q, r) => r.writeHead(200, { "content-disposition": 'attachment; filename="a.bin"' }).end(data);
      const tep = await tai(`${goc}/x`, { maxBytes: 1_000_000, thuMuc });
      assert.deepEqual([tep.tenTep, tep.soByte], ["a.bin", 300_000]);
      assert.ok(fs.readFileSync(tep.duongDan).equals(data));
    });

    it("vượt trần: khai trước, không khai, và tệp nén bung ra quá trần - đều dừng, không để lại tệp dở", async () => {
      const to = Buffer.alloc(200_000);
      const ca: http.RequestListener[] = [
        (_q, r) => r.writeHead(200, { "content-length": to.length }).end(to),
        (_q, r) => r.writeHead(200).end(to),
        (_q, r) => r.writeHead(200, { "content-encoding": "gzip" }).end(zlib.gzipSync(to)),
      ];
      for (const c of ca) {
        traLoi = c;
        await assert.rejects(tai(`${goc}/x.bin`, { maxBytes: 100_000, thuMuc }), /vượt giới hạn/);
        assert.deepEqual(fs.readdirSync(thuMuc), []);
      }
    });

    it("nhiều tệp cùng lúc không hứa cùng một chỗ trống trên đĩa", async () => {
      const { bavail, bsize } = await fs.promises.statfs(thuMuc);
      // Mỗi tệp không khai cỡ được tính bằng trần: một tệp thì vừa, hai tệp cùng lúc thì không
      const maxBytes = Math.floor((bavail * bsize - 1024 ** 3) * 0.6);
      traLoi = (_q, r) => {
        r.writeHead(200);
        setTimeout(() => r.end("xong"), 100);
      };
      const ra = await Promise.allSettled([1, 2].map((i) => tai(`${goc}/${i}.bin`, { maxBytes, thuMuc })));
      assert.deepEqual(ra.map((x) => x.status).sort(), ["fulfilled", "rejected"]);
      assert.equal((await tai(`${goc}/3.bin`, { maxBytes, thuMuc })).soByte, 4, "xong rồi thì trả lại chỗ");
    });

    it("rỗng hay đứt giữa chừng -> ném, không để lại tệp dở", async () => {
      traLoi = (_q, r) => r.writeHead(200).end();
      await assert.rejects(tai(`${goc}/x.bin`, { maxBytes: 100, thuMuc }), /rỗng/);
      traLoi = (_q, r) => {
        r.writeHead(200, { "content-length": 1000 });
        r.write("nua chung", () => r.destroy());
      };
      await assert.rejects(tai(`${goc}/x.bin`, { maxBytes: 5000, thuMuc }));
      assert.deepEqual(fs.readdirSync(thuMuc), []);
    });
  });
});
