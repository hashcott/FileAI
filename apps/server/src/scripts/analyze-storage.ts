
import mongoose from 'mongoose';
import { ChatHistory } from '../db/models/ChatHistory';
import { connectDatabase } from '../db/connection';
import dotenv from 'dotenv';

dotenv.config();

async function analyzeStorage() {
  await connectDatabase();
  
  const userId = new mongoose.Types.ObjectId().toString();
  
  // Create a heavy chat session
  const messages = [];
  for (let i = 0; i < 50; i++) {
    messages.push({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `This is message number ${i}. It has some content to simulate a real conversation. ` + 'x'.repeat(100),
      sources: i % 2 !== 0 ? [
        {
          documentId: 'doc1',
          filename: 'test.pdf',
          content: 'x'.repeat(2000), // Heavy source content
          score: 0.9
        }
      ] : [],
      timestamp: new Date()
    });
  }

  const chat = await ChatHistory.create({
    userId,
    title: 'Benchmark Chat',
    messages
  });

  // Measure size
  const chatDoc = await ChatHistory.findById(chat._id).lean();
  const jsonSize = JSON.stringify(chatDoc).length;
  
  console.log('--- Storage Analysis ---');
  console.log(`Message Count: ${messages.length}`);
  console.log(`Total Document Size: ${(jsonSize / 1024).toFixed(2)} KB`);
  console.log(`Average Size per Message: ${(jsonSize / messages.length).toFixed(2)} bytes`);
  
  // Measure fetch time (full document)
  const startFull = performance.now();
  await ChatHistory.findById(chat._id);
  const endFull = performance.now();
  console.log(`Full Fetch Time: ${(endFull - startFull).toFixed(2)} ms`);

  // Measure fetch time (optimized projection - only content)
  const startOpt = performance.now();
  await ChatHistory.findById(chat._id).select('messages.role messages.content');
  const endOpt = performance.now();
  console.log(`Optimized Fetch Time (Projection): ${(endOpt - startOpt).toFixed(2)} ms`);

  // Cleanup
  await ChatHistory.deleteMany({ userId });
  await mongoose.disconnect();
}

analyzeStorage().catch(console.error);
