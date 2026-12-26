import fs from "node:fs";
import path from "node:path";
import { tool } from "ai";
import { z } from "zod";
import { dataDir } from "../../config/env.js";
import { getTuning } from "../../config/runtime-tuning-settings.js";
import type { ToolContext } from "./index.js";
import { apiCaNhan } from "./tool-catalog-types.js";
import { guiTepTuUrl } from "./gui-tep-tu-url.js";
import { fileNameFromUrl } from "../../shared/safe-remote-download.js";
import { ketQuaLoi } from "./tool-failure-result.js";
import { guiFileKemCaption } from "./send-attachment-with-caption.js";
import { ghiChuDaGuiFile } from "./sent-by-tool-note.js";

// Chỉ cho gửi file trong data/shared-files (chặn agent đọc file tùy ý trên máy,
// vd credentials) hoặc tải từ URL http(s) công khai.
//
// Nguồn URL do LLM quyết mà LLM đọc tin của người lạ, nên đường tải phải đi qua
// safe-remote-download: chặn IP nội bộ (SSRF - loopback, 169.254.169.254...) và
// cắt theo stream khi vượt trần (`SEND_FILE_MAX_MB`). File tạm bị xóa ngay sau khi gửi.
export function createSendFileTool(ctx: ToolContext) {
  const { account, message, ghiNhanDaGui } = ctx;
  const api = apiCaNhan(ctx);
  // Ghi history ngay sau khi gửi, ở cả hai nhánh (URL và kho shared-files): tin
  // này không đi qua `deliverChatReply` nên không ai ghi hộ.
  const sendAttachment = async (filePath: string, caption: string | undefined, tenHienThi: string) => {
    await guiFileKemCaption(
      api,
      `${account.id}:${message.threadId}`,
      message.threadId,
      message.threadType,
      filePath,
      caption,
    );
    ghiNhanDaGui?.(ghiChuDaGuiFile(tenHienThi, caption));
  };

  return tool({
    description:
      "Gửi 1 file cho cuộc trò chuyện hiện tại. Nguồn: tên file có sẵn trong kho shared-files (vd 'bao-gia.pdf') hoặc URL http(s) công khai. " +
      `Nhận file tới ${getTuning("SEND_FILE_MAX_MB")} MB (video, âm thanh, tài liệu); file nặng mất một hai phút.`,
    inputSchema: z.object({
      source: z.string().describe("Tên file trong shared-files hoặc URL http(s)"),
      caption: z.string().optional().describe("Chú thích kèm file (tùy chọn)"),
      thumbnail: z
        .string()
        .optional()
        .describe("URL ảnh bìa, chỉ cho file .mp4 và chỉ khi nguồn có đưa sẵn: video hiện thành khung bấm xem ngay"),
    }),
    execute: async ({ source, caption, thumbnail }, { abortSignal }) => {
      try {
        if (/^https?:\/\//i.test(source)) {
          const { threadId, threadType } = message;
          await guiTepTuUrl(
            { api, threadId, threadType },
            `${account.id}:${threadId}`,
            { url: source, caption, thumbnail },
            abortSignal,
          );
          // Tên theo URL, KHÔNG phải tên máy chủ nguồn khai: dòng này nằm lại trong lịch sử mà model đọc ở
          // mọi lượt sau, tên do người lạ đặt là một câu chỉ dẫn sống mãi (xem `ghiChuDaGuiVideo`)
          ghiNhanDaGui?.(ghiChuDaGuiFile(fileNameFromUrl(new URL(source)), caption));
          return "Đã gửi file thành công";
        }

        const sharedDir = path.join(dataDir, "shared-files");
        // basename chặn path traversal kiểu ../../data/accounts/...
        const filePath = path.join(sharedDir, path.basename(source));
        if (!fs.existsSync(filePath)) {
          return ketQuaLoi(`Không có file "${source}" trong kho shared-files`);
        }
        await sendAttachment(filePath, caption, path.basename(source));
        return "Đã gửi file thành công";
      } catch (err) {
        return ketQuaLoi(`Gửi file thất bại: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  });
}
