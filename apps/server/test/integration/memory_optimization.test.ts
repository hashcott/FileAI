
import { createAuthenticatedContext } from '../helpers';
import { ChatHistory } from '../../src/db/models/ChatHistory';
import { MemoryService } from '../../src/services/memory-service';
import mongoose from 'mongoose';
import { getLLM } from '../../src/services/llm-service';
import { AIMessage } from '@langchain/core/messages';

// Mock getLLM
jest.mock('../../src/services/llm-service');

describe('Memory Optimization Integration', () => {
  const userId = new mongoose.Types.ObjectId().toString();

  beforeEach(async () => {
    jest.clearAllMocks();
    // Mock LLM implementation to return AIMessage
    (getLLM as jest.Mock).mockResolvedValue({
      invoke: jest.fn().mockResolvedValue(new AIMessage('This is a summarized conversation.')),
    });
  });

  it('should only fetch the requested slice of messages', async () => {
    // Create a chat with 20 messages
    const messages = Array.from({ length: 20 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `Message ${i}`,
      timestamp: new Date(),
    }));

    const chat = await ChatHistory.create({
      userId,
      title: 'Heavy Chat',
      messages,
      summary: 'Initial summary',
    });

    // Fetch context using MemoryService (should fetch last 10)
    const context = await MemoryService.getChatContext(chat._id.toString(), userId);

    expect(context.summary).toBe('Initial summary');
    expect(context.recentMessages).toHaveLength(10);
    expect(context.recentMessages[0].content).toBe('Message 10'); // 11th message (index 10)
    expect(context.recentMessages[9].content).toBe('Message 19'); // Last message
  });

  it('should update chat summary when enough messages exist', async () => {
    // Create a chat with 15 messages (enough to trigger summary)
    const messages = Array.from({ length: 15 }, (_, i) => ({
      role: 'user',
      content: `Msg ${i}`,
      timestamp: new Date(),
    }));

    const chat = await ChatHistory.create({
      userId,
      title: 'To Summarize',
      messages,
      summary: '',
    });

    // Mock the chain invocation for summary
    const mockInvoke = jest.fn().mockResolvedValue(new AIMessage('New generated summary'));
    (getLLM as jest.Mock).mockResolvedValue({
      invoke: mockInvoke,
    });

    await MemoryService.updateChatSummary(chat._id.toString(), userId);

    // Verify DB update
    const updatedChat = await ChatHistory.findById(chat._id);
    expect(updatedChat?.summary).toBe('New generated summary');
    
    // Verify LLM was called
    expect(mockInvoke).toHaveBeenCalled();
  });

  it('should NOT update summary if not enough messages', async () => {
    const messages = Array.from({ length: 5 }, (_, i) => ({
      role: 'user',
      content: `Msg ${i}`,
      timestamp: new Date(),
    }));

    const chat = await ChatHistory.create({
      userId,
      title: 'Short Chat',
      messages,
      summary: 'Old summary',
    });

    const mockInvoke = jest.fn();
    (getLLM as jest.Mock).mockResolvedValue({
      invoke: mockInvoke,
    });

    await MemoryService.updateChatSummary(chat._id.toString(), userId);

    const updatedChat = await ChatHistory.findById(chat._id);
    expect(updatedChat?.summary).toBe('Old summary');
    expect(mockInvoke).not.toHaveBeenCalled();
  });
});
