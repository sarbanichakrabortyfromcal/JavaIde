const express = require("express");
const http = require("http");
const WebSocket = require("ws");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

// সুরক্ষা সীমা (Safety Limits)
const EXECUTION_TIMEOUT_MS = 20000; // সর্বোচ্চ ১০ সেকেন্ড চলবে
const MAX_OUTPUT_CHARS = 15000;     // সর্বোচ্চ ১৫,০০০ অক্ষর প্রিন্ট করতে পারবে

// হেলথ চেক রুট (Render-এর জন্য)
app.get("/", (req, res) => {
  res.send("Interactive Java Compiler Server is Running!");
});

wss.on("connection", (ws) => {
  let javaProcess = null;
  let tempDir = null;
  let executionTimer = null;

  ws.on("message", (message) => {
    try {
      const data = JSON.parse(message);

      if (data.type === "run") {
        // আগের কোনো প্রসেস বা টাইমার চললে বন্ধ করা
        if (executionTimer) clearTimeout(executionTimer);
        if (javaProcess) {
          javaProcess.kill("SIGKILL");
        }

        // প্রতিটি রানের জন্য আলাদা টেম্পোরারি ফোল্ডার তৈরি
        tempDir = fs.mkdtempSync(path.join("/tmp", "java-"));
        
        // কোড থেকে public class-এর নাম খুঁজে বের করা (না পেলে Main.java)
        const match = data.code.match(/public\s+class\s+([A-Za-z0-9_]+)/);
        const className = match ? match[1] : "Main";
        const filePath = path.join(tempDir, `${className}.java`);

        fs.writeFileSync(filePath, data.code);

        // ১. জাভা কোড কম্পাইল করা (javac)
        const compile = spawn("javac", [filePath]);
        let compileError = "";

        compile.stderr.on("data", (err) => {
          compileError += err.toString();
        });

        compile.on("close", (code) => {
          if (code !== 0) {
            ws.send(JSON.stringify({ type: "output", text: compileError }));
            ws.send(JSON.stringify({ type: "exit" }));
            cleanup(tempDir);
            return;
          }

          // ২. কম্পাইল সফল হলে প্রোগ্রাম রান করা (মেমোরি লিমিট -Xmx128m সহ)
          javaProcess = spawn("java", ["-Xmx128m", "-cp", tempDir, className]);
          
          let totalOutputChars = 0;
          let isKilledByGuard = false;

          // টাইমআউট সেট করা (ইনফাইনাইট লুপ আটকাতে)
          executionTimer = setTimeout(() => {
            if (javaProcess && !isKilledByGuard) {
              isKilledByGuard = true;
              javaProcess.kill("SIGKILL");
              ws.send(JSON.stringify({ 
                type: "output", 
                text: `\n\n⚠️ Time Limit Exceeded (${EXECUTION_TIMEOUT_MS / 1000}s): Possible Infinite Loop detected!\n` 
              }));
            }
          }, EXECUTION_TIMEOUT_MS);

          javaProcess.stdout.on("data", (out) => {
            if (isKilledByGuard) return;

            const chunk = out.toString();
            totalOutputChars += chunk.length;

            // আউটপুট ফ্লাড চেক (খুব বেশি প্রিন্ট হলে বন্ধ করা)
            if (totalOutputChars > MAX_OUTPUT_CHARS) {
              isKilledByGuard = true;
              clearTimeout(executionTimer);
              javaProcess.kill("SIGKILL");
              ws.send(JSON.stringify({ 
                type: "output", 
                text: `\n\n⚠️ Output Limit Exceeded: Too much text printed (Infinite Loop)!\n` 
              }));
              return;
            }

            ws.send(JSON.stringify({ type: "output", text: chunk }));
          });

          javaProcess.stderr.on("data", (err) => {
            if (!isKilledByGuard) {
              ws.send(JSON.stringify({ type: "output", text: err.toString() }));
            }
          });

          javaProcess.on("close", () => {
            clearTimeout(executionTimer);
            ws.send(JSON.stringify({ type: "exit" }));
            javaProcess = null;
            cleanup(tempDir);
          });
        });

      } else if (data.type === "input") {
        // ইউজার কনসোলে কিছু লিখে Enter চাপলে তা চলমান জাভা প্রোগ্রামে পাঠানো
        if (javaProcess && javaProcess.stdin.writable) {
          javaProcess.stdin.write(data.text + "\n");
        }
      }
    } catch (e) {
      ws.send(JSON.stringify({ type: "output", text: "Server Error: " + e.message }));
    }
  });

  ws.on("close", () => {
    if (executionTimer) clearTimeout(executionTimer);
    if (javaProcess) javaProcess.kill("SIGKILL");
    cleanup(tempDir);
  });
});

function cleanup(dir) {
  if (dir && fs.existsSync(dir)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
