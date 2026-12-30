# Kell Crawl

Dán link vào, tool tự nhận nguồn, tải dữ liệu về và chia thư mục theo loại file.

## Cài đặt

Cần Node.js 22.1 trở lên và Chrome hoặc Edge.

```bash
npm install
npm start
```

Trình duyệt sẽ mở `http://localhost:4600`. Máy không có Chrome/Edge thì chạy thêm `npx playwright install chromium`.

## Nguồn hỗ trợ

| Nguồn | Link | Lấy gì |
|---|---|---|
| Facebook | `facebook.com/<ten>/photos`, `profile.php?id=...` | Ảnh trên tab Ảnh, bản gốc |
| E-Hentai | `/s/...` hoặc `/g/...` | Lần lượt từng ảnh trong gallery |
| Trang web | Mọi link khác, kể cả link file | Ảnh, video, âm thanh, tài liệu, bảng dữ liệu, nội dung chữ |

Video phát dạng luồng (HLS/DASH, ví dụ YouTube) chưa được hỗ trợ.

**Mở trình duyệt và crawl là hai bước riêng.** Bấm **Mở cửa sổ**, đăng nhập nếu cần, rồi bấm **Bắt đầu crawl**.
Facebook bắt buộc mở cửa sổ và đăng nhập trước; các nguồn khác không mở thì chạy ngầm. Đóng cửa sổ khi đang crawl thì
link đó dừng và báo lỗi, bấm **Chạy lại** để tiếp tục.

**Nhiều link:** chọn chạy song song (2 đến 8 link cùng lúc, mặc định 3) hoặc lần lượt. Các link của cùng một nguồn dùng chung
một lần đăng nhập. Cách chia cửa sổ: cùng trang web thì chung cửa sổ (mặc định), tất cả là tab trong một cửa sổ, hoặc
mỗi link một cửa sổ.

**Facebook:** session được lưu trong `script5/.fb-profile/`. Danh sách ảnh cũ trong `script5/data/` được dùng lại.

## Kết quả

```text
output/<nguồn>/<bộ dữ liệu>/
  images/  videos/  audio/  documents/  data/  text/  archives/  other/
  items.json     Thông tin từng mục: link gốc, trang chứa, loại, file, trạng thái
  crawl.log
```

Loại được xác định theo nội dung file, rồi `Content-Type`, rồi đuôi file. Chạy lại một link sẽ bỏ qua file đã có
và thử lại file lỗi.

**Chạy tiếp hay chạy mới:** **Chạy tiếp** giữ tiến độ và file đã có. **Chạy mới** quên hết và crawl lại từ đầu.
**Xoá** bỏ dòng khỏi bảng Tiến trình; file đã tải vẫn giữ, trừ khi bạn chọn bỏ. Dữ liệu bị bỏ nằm trong
`output/_da-xoa/`, tự xoá thư mục đó khi không cần nữa.

## Dùng trong terminal

```bash
npm run crawl -- https://example.com/tin --max-pages 5 --link-filter /bai-viet/
npm run crawl -- <link 1> <link 2> --parallel 2
node bin/kell.js --help
```

## Thêm nguồn mới

**Trang kiểu "xem ảnh rồi bấm Next":** thêm một file JSON vào `src/recipes/`, không cần viết code. Xem mẫu
[`ehentai.json`](src/recipes/ehentai.json):

| Trường | Ý nghĩa |
|---|---|
| `id`, `label` | Tên thư mục output và tên hiển thị |
| `match` | Regex nhận link; nhóm `( )` đầu tiên khớp được dùng làm tên bộ dữ liệu |
| `item`, `next` | CSS selector của ảnh và của nút Next |
| `entry` | Tuỳ chọn: link chứa `when` thì mở phần tử `selector` đầu tiên trước |
| `waitMs` | Thời gian chờ sau khi mở mỗi trang |

**Trang phức tạp hơn:** viết một module trong `src/sources/` rồi thêm vào `src/sources/index.js`. Module chỉ cần
tìm link; việc tải, thử lại, chống trùng và phân loại do lõi lo.

## Phát triển

`npm test` chạy trên trang web giả lập, không cần mạng.

`script5/` là phần crawl Facebook mà tool đang gọi.
